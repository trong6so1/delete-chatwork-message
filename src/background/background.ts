import type {
  BackgroundToContentMessage,
  ChatworkAuth,
  ChatworkMessage,
  CommandResponse,
  ContentAuthFallbackResponse,
  ContentDeleteMessageResponse,
  ContentFetchPageResponse,
  DeleteMode,
  DetectTabResponse,
  ExtensionState,
  MyMessageMeta,
  PopupToBackgroundMessage,
  StateSnapshot,
  StateUpdatedBroadcast,
} from '../types/messages';
import {
  abortableSleep,
  compareMessageIdAsc,
  computeMessageStats,
  createInitialState,
  DELETE_DELAY_MAX_MS,
  DELETE_DELAY_MIN_MS,
  filterMessagesByDateRange,
  filterMyActiveMessages,
  formatNumber,
  getRandomDelayMs,
  parseChatworkRoomUrl,
  SCAN_PAGE_DELAY_MAX_MS,
  SCAN_PAGE_DELAY_MIN_MS,
  validateDateRange,
} from '../utils/chatwork';

const STORAGE_STATE_KEY = 'cw_deleter_state_v1';
const STORAGE_MESSAGES_KEY = 'cw_deleter_messages_v1';
const MAX_SCAN_PAGES = 5000;
const RATE_LIMIT_BACKOFF_MS = 5000;

let state: ExtensionState = createInitialState();
let scannedMessages: ChatworkMessage[] = [];
let activeAbortController: AbortController | null = null;
let stateHydrated = false;

/**
 * Tạo snapshot nhẹ gửi về Popup (chỉ truyền metadata { id, sendTime } của tin nhắn bản thân
 * để Popup preview số lượng tin khớp khoảng ngày ngay lập tức).
 */
function buildSnapshot(): StateSnapshot {
  const myMessagesMeta: MyMessageMeta[] = state.myid
    ? filterMyActiveMessages(scannedMessages, state.myid).map((m) => ({
        id: m.id,
        sendTime: m.sendTime,
      }))
    : [];

  return {
    state: { ...state },
    myMessagesMeta,
  };
}

/**
 * Khôi phục state từ chrome.storage.session nếu Service Worker vừa thức dậy.
 */
async function ensureHydrated(): Promise<void> {
  if (stateHydrated) return;
  stateHydrated = true;

  try {
    const stored = await chrome.storage.session.get([
      STORAGE_STATE_KEY,
      STORAGE_MESSAGES_KEY,
    ]);
    if (stored[STORAGE_STATE_KEY]) {
      const saved: ExtensionState = {
        ...createInitialState(),
        ...(stored[STORAGE_STATE_KEY] as Partial<ExtensionState>),
      };
      // Nếu SW từng bị dừng đột ngột khi đang chạy, reset về trạng thái an toàn
      if (
        (saved.phase === 'scanning' || saved.phase === 'deleting') &&
        !activeAbortController
      ) {
        saved.phase = 'stopped';
        saved.statusMessage = 'Tiến trình trước đã bị ngắt khi trình duyệt nghỉ.';
      }
      state = saved;
    }
    if (Array.isArray(stored[STORAGE_MESSAGES_KEY])) {
      scannedMessages = stored[STORAGE_MESSAGES_KEY] as ChatworkMessage[];
    }
  } catch {
    // Ignore storage read failures
  }
}

/**
 * Lưu state và broadcast real-time tới Popup đang mở.
 */
async function persistAndBroadcast(saveMessages = false): Promise<void> {
  state.updatedAt = Date.now();
  const snapshot = buildSnapshot();

  try {
    const payload: Record<string, unknown> = {
      [STORAGE_STATE_KEY]: snapshot.state,
    };
    if (saveMessages) {
      payload[STORAGE_MESSAGES_KEY] = scannedMessages;
    }
    await chrome.storage.session.set(payload);
  } catch {
    // Fallback: vẫn lưu state ngay cả khi danh sách tin nhắn quá lớn
    try {
      await chrome.storage.session.set({
        [STORAGE_STATE_KEY]: snapshot.state,
      });
    } catch {
      // Ignore
    }
  }

  const broadcast: StateUpdatedBroadcast = {
    type: 'STATE_UPDATED',
    snapshot,
  };
  chrome.runtime.sendMessage(broadcast).catch(() => {
    // Popup chưa mở -> bỏ qua lỗi "Receiving end does not exist"
  });
}

function updateState(
  patch: Partial<ExtensionState>,
  saveMessages = false,
): Promise<void> {
  state = {
    ...state,
    ...patch,
    updatedAt: Date.now(),
  };
  return persistAndBroadcast(saveMessages);
}

/**
 * Tìm tab Chatwork đang mở (ưu tiên tab đang active).
 */
async function findChatworkTab(): Promise<chrome.tabs.Tab | null> {
  const [activeTab] = await chrome.tabs.query({
    active: true,
    currentWindow: true,
  });
  if (
    activeTab?.id !== undefined &&
    activeTab.url?.startsWith('https://www.chatwork.com/')
  ) {
    return activeTab;
  }

  const chatworkTabs = await chrome.tabs.query({
    url: 'https://www.chatwork.com/*',
  });
  const readyTab =
    chatworkTabs.find((t) => t.id !== undefined && t.status === 'complete') ??
    chatworkTabs.find((t) => t.id !== undefined);

  return readyTab ?? null;
}

/**
 * Gửi message tới content script trên tab Chatwork.
 */
function sendToContent<T>(
  tabId: number,
  message: BackgroundToContentMessage,
): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, message, (response: T) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        reject(new Error(lastError.message));
        return;
      }
      resolve(response);
    });
  });
}

/**
 * Đảm bảo content.js đã được inject vào tab Chatwork (hữu ích khi tab mở từ trước khi cài extension).
 */
async function ensureContentScript(tabId: number): Promise<void> {
  try {
    const ping = await sendToContent<{ ok?: boolean }>(tabId, {
      type: 'CW_PING',
    });
    if (ping?.ok) return;
  } catch {
    // Chưa có content script -> inject động
  }

  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content.js'],
  });

  const retryPing = await sendToContent<{ ok?: boolean }>(tabId, {
    type: 'CW_PING',
  });
  if (!retryPing?.ok) {
    throw new Error(
      'Không thể kết nối với content script trên tab Chatwork. Hãy tải lại (F5) trang Chatwork.',
    );
  }
}

/**
 * Tự động lấy myid & ACCESS_TOKEN từ tab Chatwork:
 * 1. Ưu tiên đọc trực tiếp từ MAIN world (window.myid, window.ACCESS_TOKEN, window.CW, window.AC)
 * 2. Fallback sang content.ts (quét <script> inline, DOM và storage)
 */
async function extractChatworkAuth(): Promise<ChatworkAuth> {
  const tab = await findChatworkTab();
  if (!tab || tab.id === undefined) {
    throw new Error(
      'Không tìm thấy tab Chatwork đang mở. Vui lòng mở https://www.chatwork.com và đăng nhập trước.',
    );
  }

  const tabId = tab.id;
  await ensureContentScript(tabId);

  let myid: string | null = null;
  let accessToken: string | null = null;

  // Bước 1: Đọc trực tiếp từ MAIN world (an toàn CSP theo chuẩn MV3)
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => {
        const w = window as unknown as Record<string, unknown>;
        const cw = w.CW as Record<string, unknown> | undefined;
        const ac = w.AC as Record<string, unknown> | undefined;

        const rawMyId =
          w.myid ?? cw?.myid ?? ac?.myid ?? w.MYID ?? null;
        const rawToken =
          w.ACCESS_TOKEN ??
          cw?.access_token ??
          cw?.ACCESS_TOKEN ??
          cw?.token ??
          w.access_token ??
          null;

        let detectedMyId =
          rawMyId !== null && rawMyId !== undefined
            ? String(rawMyId).trim()
            : null;

        if (!detectedMyId && typeof performance?.getEntriesByType === 'function') {
          const entries = performance.getEntriesByType('resource');
          for (let i = entries.length - 1; i >= 0; i -= 1) {
            const name = entries[i]?.name ?? '';
            if (name.includes('/gateway')) {
              const m = /[?&]myid=(\d+)/.exec(name);
              if (m?.[1]) {
                detectedMyId = m[1];
                break;
              }
            }
          }
        }

        return {
          myid: detectedMyId,
          accessToken:
            typeof rawToken === 'string' && rawToken.trim().length > 0
              ? rawToken.trim()
              : null,
        };
      },
    });

    const mainResult = results[0]?.result;
    if (mainResult?.myid) myid = mainResult.myid;
    if (mainResult?.accessToken) accessToken = mainResult.accessToken;
  } catch {
    // Tiếp tục sang bước fallback nếu MAIN world bị hạn chế
  }

  // Bước 2: Fallback qua content.ts (inline <script> / DOM / storage)
  if (!myid || !accessToken) {
    const fallback = await sendToContent<ContentAuthFallbackResponse>(tabId, {
      type: 'CW_GET_AUTH_FALLBACK',
    });
    if (!myid && fallback?.myid) myid = fallback.myid;
    if (!accessToken && fallback?.accessToken) {
      accessToken = fallback.accessToken;
    }
  }

  if (!myid || !accessToken) {
    throw new Error(
      'Không thể lấy phiên đăng nhập (myid / ACCESS_TOKEN) từ Chatwork. Hãy đảm bảo bạn đã đăng nhập và tải lại trang Chatwork (F5).',
    );
  }

  return { myid, accessToken, tabId };
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

/**
 * Luồng Quét tin nhắn trong Room (load_chat + phân trang load_old_chat).
 */
async function runScanJob(rawRoomUrl: string): Promise<void> {
  const validation = parseChatworkRoomUrl(rawRoomUrl);
  if (!validation.valid || !validation.roomId) {
    await updateState({
      phase: 'error',
      roomUrl: rawRoomUrl,
      errorMessage: validation.error ?? 'URL Room không hợp lệ.',
      statusMessage: 'URL không hợp lệ.',
    });
    return;
  }

  const roomId = validation.roomId;
  const controller = new AbortController();
  activeAbortController = controller;
  scannedMessages = [];

  await updateState(
    {
      phase: 'scanning',
      roomUrl: validation.normalizedUrl,
      roomId,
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
      errorMessage: null,
      statusMessage: 'Đang kết nối phiên đăng nhập Chatwork...',
    },
    true,
  );

  try {
    const auth = await extractChatworkAuth();

    await updateState({
      myid: auth.myid,
      statusMessage: `Đã xác thực (ID: ${auth.myid}). Đang quét lịch sử room ${roomId}...`,
    });

    const uniqueMap = new Map<string, ChatworkMessage>();
    let nextFirstChatId: string | undefined = undefined;
    let page = 0;

    while (page < MAX_SCAN_PAGES) {
      if (controller.signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      page += 1;
      const pageRes: ContentFetchPageResponse =
        await sendToContent<ContentFetchPageResponse>(auth.tabId, {
          type: 'CW_FETCH_CHAT_PAGE',
          roomId,
          myid: auth.myid,
          accessToken: auth.accessToken,
          firstChatId: nextFirstChatId,
        });

      if (!pageRes.ok) {
        if (pageRes.statusCode === 429) {
          await updateState({
            statusMessage:
              'Chatwork tạm giới hạn tốc độ quét (429). Đang chờ 5 giây để tiếp tục...',
          });
          await abortableSleep(RATE_LIMIT_BACKOFF_MS, controller.signal);
          page -= 1;
          continue;
        }
        throw new Error(
          pageRes.error || 'Không thể tải danh sách tin nhắn từ Chatwork.',
        );
      }

      let newlyAdded = 0;
      let oldestIdInBatch: string | null = null;

      for (const msg of pageRes.messages) {
        if (!uniqueMap.has(msg.id)) {
          uniqueMap.set(msg.id, msg);
          newlyAdded += 1;
        }
        if (
          oldestIdInBatch === null ||
          compareMessageIdAsc(msg.id, oldestIdInBatch) < 0
        ) {
          oldestIdInBatch = msg.id;
        }
      }

      scannedMessages = Array.from(uniqueMap.values());
      const stats = computeMessageStats(scannedMessages, auth.myid);

      await updateState({
        totalMessagesInRoom: stats.totalActive,
        myMessagesCount: stats.myActive,
        myDeletedMessagesCount: stats.myDeleted,
        otherDeletedMessagesCount: stats.otherDeleted,
        unknownDeletedMessagesCount: stats.unknownDeleted,
        scannedPages: page,
        statusMessage: `Đang quét trang ${page}... (${formatNumber(stats.totalActive)} tin nhắn, của bạn: ${formatNumber(stats.myActive)})`,
      });

      // Điều kiện dừng phân trang
      if (
        pageRes.rawCount === 0 ||
        newlyAdded === 0 ||
        !oldestIdInBatch ||
        !pageRes.hasMoreHint
      ) {
        break;
      }

      if (
        nextFirstChatId !== undefined &&
        compareMessageIdAsc(oldestIdInBatch, nextFirstChatId) >= 0
      ) {
        break;
      }

      nextFirstChatId = oldestIdInBatch;
      const scanDelay = getRandomDelayMs(
        SCAN_PAGE_DELAY_MIN_MS,
        SCAN_PAGE_DELAY_MAX_MS,
      );
      await abortableSleep(scanDelay, controller.signal);
    }

    const finalStats = computeMessageStats(scannedMessages, auth.myid);

    await updateState(
      {
        phase: 'scanned',
        totalMessagesInRoom: finalStats.totalActive,
        myMessagesCount: finalStats.myActive,
        myDeletedMessagesCount: finalStats.myDeleted,
        otherDeletedMessagesCount: finalStats.otherDeleted,
        unknownDeletedMessagesCount: finalStats.unknownDeleted,
        errorMessage: null,
        statusMessage:
          finalStats.myActive > 0
            ? `Quét hoàn tất! Tìm thấy ${formatNumber(finalStats.myActive)} tin nhắn của bạn có thể xóa.`
            : 'Quét hoàn tất! Không có tin nhắn nào của bạn trong room này.',
      },
      true,
    );
  } catch (err) {
    if (isAbortError(err)) {
      const currentStats = computeMessageStats(scannedMessages, state.myid);
      await updateState(
        {
          phase: scannedMessages.length > 0 ? 'scanned' : 'stopped',
          totalMessagesInRoom: currentStats.totalActive,
          myMessagesCount: currentStats.myActive,
          myDeletedMessagesCount: currentStats.myDeleted,
          otherDeletedMessagesCount: currentStats.otherDeleted,
          unknownDeletedMessagesCount: currentStats.unknownDeleted,
          errorMessage: null,
          statusMessage: `Đã dừng quét ở trang ${state.scannedPages}. Đã tải ${formatNumber(currentStats.totalActive)} tin nhắn.`,
        },
        true,
      );
    } else {
      await updateState(
        {
          phase: 'error',
          errorMessage:
            err instanceof Error
              ? err.message
              : 'Đã xảy ra lỗi không xác định khi quét tin nhắn.',
          statusMessage: 'Quét tin nhắn thất bại.',
        },
        true,
      );
    }
  } finally {
    if (activeAbortController === controller) {
      activeAbortController = null;
    }
  }
}

/**
 * Hàng đợi (Queue) xóa tin nhắn tuần tự với độ trễ ngẫu nhiên 800ms - 1500ms,
 * hỗ trợ cập nhật tiến độ real-time và dừng khẩn cấp tức thì.
 */
async function runDeleteJob(
  mode: DeleteMode,
  roomId: string,
  dateRange?: { startDate: string; endDate: string },
): Promise<void> {
  if (!state.roomId || state.roomId !== roomId || !state.myid) {
    await updateState({
      phase: 'error',
      errorMessage: 'Vui lòng quét tin nhắn của Room này trước khi xóa.',
      statusMessage: 'Chưa có dữ liệu quét cho Room này.',
    });
    return;
  }

  let targets = filterMyActiveMessages(scannedMessages, state.myid);

  if (mode === 'date_range') {
    if (!dateRange) {
      await updateState({
        phase: 'error',
        errorMessage: 'Thiếu khoảng thời gian để lọc tin nhắn.',
      });
      return;
    }

    const dateCheck = validateDateRange(dateRange.startDate, dateRange.endDate);
    if (!dateCheck.valid) {
      await updateState({
        phase: 'error',
        errorMessage: dateCheck.error ?? 'Khoảng ngày không hợp lệ.',
      });
      return;
    }

    targets = filterMessagesByDateRange(
      targets,
      dateCheck.startUnixSec,
      dateCheck.endUnixSec,
    );
  }

  if (targets.length === 0) {
    await updateState({
      phase: 'scanned',
      errorMessage:
        mode === 'date_range'
          ? 'Không có tin nhắn nào của bạn nằm trong khoảng ngày đã chọn.'
          : 'Không có tin nhắn nào của bạn để xóa.',
      statusMessage: 'Không tìm thấy tin nhắn phù hợp.',
    });
    return;
  }

  // Sắp xếp mới nhất -> cũ nhất để dễ theo dõi trực tiếp trên màn hình Chatwork
  targets = [...targets].sort((a, b) => compareMessageIdAsc(b.id, a.id));

  const controller = new AbortController();
  activeAbortController = controller;

  let processedCount = 0;
  let deletedCount = 0;
  let failedCount = 0;
  const totalTargets = targets.length;

  await updateState({
    phase: 'deleting',
    deleteMode: mode,
    targetCount: totalTargets,
    processedCount: 0,
    deletedCount: 0,
    failedCount: 0,
    errorMessage: null,
    statusMessage: `Đang chuẩn bị xóa 0/${formatNumber(totalTargets)} tin nhắn...`,
  });

  try {
    const auth = await extractChatworkAuth();

    for (let i = 0; i < targets.length; i += 1) {
      if (controller.signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      const targetMsg = targets[i];
      let deleteRes = await sendToContent<ContentDeleteMessageResponse>(
        auth.tabId,
        {
          type: 'CW_DELETE_MESSAGE',
          roomId,
          myid: auth.myid,
          accessToken: auth.accessToken,
          chatId: targetMsg.id,
        },
      );

      // Nếu gặp 429 Too Many Requests: tạm nghỉ 5s rồi thử lại 1 lần để tránh bị khóa
      if (!deleteRes.ok && deleteRes.statusCode === 429) {
        await updateState({
          statusMessage: `Chatwork giới hạn tốc độ (429). Tạm nghỉ 5s trước khi thử lại (${processedCount}/${formatNumber(totalTargets)})...`,
        });
        await abortableSleep(RATE_LIMIT_BACKOFF_MS, controller.signal);

        deleteRes = await sendToContent<ContentDeleteMessageResponse>(
          auth.tabId,
          {
            type: 'CW_DELETE_MESSAGE',
            roomId,
            myid: auth.myid,
            accessToken: auth.accessToken,
            chatId: targetMsg.id,
          },
        );

        if (!deleteRes.ok && deleteRes.statusCode === 429) {
          throw new Error(
            'Chatwork tiếp tục báo giới hạn tốc độ (HTTP 429). Tiến trình đã tự dừng để bảo vệ tài khoản của bạn.',
          );
        }
      }

      processedCount += 1;
      if (deleteRes.ok) {
        deletedCount += 1;
        targetMsg.isDeleted = true;
      } else {
        failedCount += 1;
      }

      const currentStats = computeMessageStats(scannedMessages, auth.myid);

      await updateState({
        totalMessagesInRoom: currentStats.totalActive,
        myMessagesCount: currentStats.myActive,
        myDeletedMessagesCount: currentStats.myDeleted,
        otherDeletedMessagesCount: currentStats.otherDeleted,
        unknownDeletedMessagesCount: currentStats.unknownDeleted,
        processedCount,
        deletedCount,
        failedCount,
        statusMessage: `Đang xóa: ${formatNumber(processedCount)}/${formatNumber(totalTargets)} tin nhắn...`,
      });

      // Chờ ngẫu nhiên 800ms - 1500ms giữa mỗi request xóa để chống Rate-Limit
      if (i < targets.length - 1) {
        const delayMs = getRandomDelayMs(
          DELETE_DELAY_MIN_MS,
          DELETE_DELAY_MAX_MS,
        );
        await abortableSleep(delayMs, controller.signal);
      }
    }

    const finalStats = computeMessageStats(scannedMessages, auth.myid);

    await updateState(
      {
        phase: 'completed',
        totalMessagesInRoom: finalStats.totalActive,
        myMessagesCount: finalStats.myActive,
        myDeletedMessagesCount: finalStats.myDeleted,
        otherDeletedMessagesCount: finalStats.otherDeleted,
        unknownDeletedMessagesCount: finalStats.unknownDeleted,
        processedCount,
        deletedCount,
        failedCount,
        errorMessage:
          failedCount > 0
            ? `Có ${formatNumber(failedCount)} tin nhắn không thể xóa (có thể đã bị xóa trước đó hoặc hết quyền).`
            : null,
        statusMessage: `Hoàn tất! Đã xóa thành công ${formatNumber(deletedCount)}/${formatNumber(totalTargets)} tin nhắn.`,
      },
      true,
    );
  } catch (err) {
    const currentStats = computeMessageStats(scannedMessages, state.myid);

    if (isAbortError(err)) {
      await updateState(
        {
          phase: 'stopped',
          totalMessagesInRoom: currentStats.totalActive,
          myMessagesCount: currentStats.myActive,
          myDeletedMessagesCount: currentStats.myDeleted,
          otherDeletedMessagesCount: currentStats.otherDeleted,
          unknownDeletedMessagesCount: currentStats.unknownDeleted,
          processedCount,
          deletedCount,
          failedCount,
          errorMessage: null,
          statusMessage: `Đã dừng khẩn cấp! Đã xóa ${formatNumber(deletedCount)}/${formatNumber(totalTargets)} tin nhắn.`,
        },
        true,
      );
    } else {
      await updateState(
        {
          phase: 'error',
          totalMessagesInRoom: currentStats.totalActive,
          myMessagesCount: currentStats.myActive,
          myDeletedMessagesCount: currentStats.myDeleted,
          otherDeletedMessagesCount: currentStats.otherDeleted,
          unknownDeletedMessagesCount: currentStats.unknownDeleted,
          processedCount,
          deletedCount,
          failedCount,
          errorMessage:
            err instanceof Error
              ? err.message
              : 'Đã xảy ra lỗi trong quá trình xóa tin nhắn.',
          statusMessage: `Tiến trình dừng do lỗi (${formatNumber(deletedCount)}/${formatNumber(totalTargets)} đã xóa).`,
        },
        true,
      );
    }
  } finally {
    if (activeAbortController === controller) {
      activeAbortController = null;
    }
  }
}

/**
 * Lắng nghe lệnh điều khiển từ Popup UI.
 */
chrome.runtime.onMessage.addListener(
  (
    message: PopupToBackgroundMessage,
    _sender,
    sendResponse: (response: unknown) => void,
  ) => {
    void (async () => {
      await ensureHydrated();

      switch (message.type) {
        case 'GET_STATE': {
          sendResponse(buildSnapshot());
          return;
        }

        case 'DETECT_CHATWORK_TAB': {
          try {
            const tab = await findChatworkTab();
            if (!tab?.url) {
              const res: DetectTabResponse = { ok: true, found: false };
              sendResponse(res);
              return;
            }
            const parsed = parseChatworkRoomUrl(tab.url);
            const res: DetectTabResponse = {
              ok: true,
              found: true,
              tabUrl: parsed.valid ? parsed.normalizedUrl : tab.url,
              roomId: parsed.roomId,
            };
            sendResponse(res);
          } catch {
            sendResponse({ ok: false, found: false } satisfies DetectTabResponse);
          }
          return;
        }

        case 'START_SCAN': {
          if (activeAbortController) {
            sendResponse({
              ok: false,
              error: 'Đang có tiến trình khác chạy. Vui lòng đợi hoặc nhấn Dừng.',
            } satisfies CommandResponse);
            return;
          }
          sendResponse({ ok: true } satisfies CommandResponse);
          void runScanJob(message.roomUrl);
          return;
        }

        case 'START_DELETE_ALL': {
          if (activeAbortController) {
            sendResponse({
              ok: false,
              error: 'Đang có tiến trình khác chạy. Vui lòng đợi hoặc nhấn Dừng.',
            } satisfies CommandResponse);
            return;
          }
          sendResponse({ ok: true } satisfies CommandResponse);
          void runDeleteJob('all', message.roomId);
          return;
        }

        case 'START_DELETE_BY_DATE': {
          if (activeAbortController) {
            sendResponse({
              ok: false,
              error: 'Đang có tiến trình khác chạy. Vui lòng đợi hoặc nhấn Dừng.',
            } satisfies CommandResponse);
            return;
          }
          sendResponse({ ok: true } satisfies CommandResponse);
          void runDeleteJob('date_range', message.roomId, {
            startDate: message.startDate,
            endDate: message.endDate,
          });
          return;
        }

        case 'STOP_JOB': {
          if (activeAbortController) {
            activeAbortController.abort();
            sendResponse({ ok: true } satisfies CommandResponse);
          } else {
            sendResponse({
              ok: false,
              error: 'Không có tiến trình nào đang chạy.',
            } satisfies CommandResponse);
          }
          return;
        }

        default:
          sendResponse({
            ok: false,
            error: 'Lệnh không được hỗ trợ.',
          } satisfies CommandResponse);
      }
    })();

    return true;
  },
);
