import type {
  BackgroundToContentMessage,
  ChatworkMessage,
  ContentAuthFallbackResponse,
  ContentDeleteMessageResponse,
  ContentFetchPageResponse,
} from '../types/messages';

declare global {
  interface Window {
    __CW_BULK_DELETER_CONTENT_LOADED__?: boolean;
  }
}

interface RawGatewayChatItem {
  id?: string | number;
  aid?: string | number;
  account_id?: string | number;
  tm?: string | number;
  send_time?: string | number;
  msg?: string;
  dlt?: number | boolean;
  is_deleted?: boolean;
}

interface RawGatewayResponse {
  status?: {
    success?: boolean;
    message?: string;
  };
  result?: {
    chat_list?: RawGatewayChatItem[];
    has_old?: boolean;
  };
}

const GATEWAY_DIR_BASE_URL = 'https://www.chatwork.com/gateway';
const GATEWAY_LEGACY_URL = 'https://www.chatwork.com/gateway.php';
const GATEWAY_VERSION_PARAMS = '_v=1.80a&_av=5&ln=en';

/**
 * Bảo toàn ID tin nhắn 64-bit (19 chữ số của Chatwork) trước khi JSON.parse
 * để không bị làm tròn vượt quá Number.MAX_SAFE_INTEGER.
 */
function safeParseGatewayJson(rawText: string): RawGatewayResponse {
  const safeText = rawText.replace(
    /"(id|chat_id|aid|account_id)"\s*:\s*(\d{15,})/g,
    '"$1":"$2"',
  );
  return JSON.parse(safeText) as RawGatewayResponse;
}

/**
 * Fallback trích xuất myid và ACCESS_TOKEN từ inline <script>, DOM và Web Storage
 * trong trường hợp cần bổ sung cho script MAIN world.
 */
function extractAuthFromDomAndStorage(): ContentAuthFallbackResponse {
  let myid: string | null = null;
  let accessToken: string | null = null;

  // 1. Quét nội dung các thẻ <script> inline trong trang Chatwork
  const scripts = Array.from(document.scripts);
  for (const script of scripts) {
    const content = script.textContent;
    if (!content) continue;

    if (!accessToken) {
      const tokenMatch =
        /(?:var|let|const|window\.)?\s*ACCESS_TOKEN\s*=\s*['"]([^'"]+)['"]/.exec(
          content,
        );
      if (tokenMatch?.[1]) {
        accessToken = tokenMatch[1].trim();
      }
    }

    if (!myid) {
      const myidMatch =
        /(?:var|let|const|window\.)?\s*myid\s*=\s*['"]?(\d+)['"]?/.exec(
          content,
        );
      if (myidMatch?.[1]) {
        myid = myidMatch[1].trim();
      }
    }

    if (myid && accessToken) break;
  }

  // 2. Fallback kiểm tra performance resource URLs (/gateway/...?myid=...)
  if (!myid && typeof performance?.getEntriesByType === 'function') {
    const entries = performance.getEntriesByType('resource');
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const name = entries[i]?.name ?? '';
      if (name.includes('/gateway')) {
        const match = /[?&]myid=(\d+)/.exec(name);
        if (match?.[1]) {
          myid = match[1];
          break;
        }
      }
    }
  }

  // 3. Fallback kiểm tra DOM attributes của Chatwork
  if (!myid) {
    const myProfileEl = document.querySelector<HTMLElement>(
      '[data-aid], #_myStatusIcon[data-aid], ._avatar[data-aid]',
    );
    const dataAid = myProfileEl?.getAttribute('data-aid');
    if (dataAid && /^\d+$/.test(dataAid)) {
      myid = dataAid;
    }
  }

  // 3. Fallback kiểm tra localStorage / sessionStorage
  const storages: Storage[] = [];
  try {
    storages.push(window.localStorage);
  } catch {
    // Ignore storage access errors
  }
  try {
    storages.push(window.sessionStorage);
  } catch {
    // Ignore storage access errors
  }

  for (const storage of storages) {
    if (myid && accessToken) break;
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (!key) continue;
      const value = storage.getItem(key) ?? '';

      if (!myid && /myid|account_id/i.test(key) && /^\d+$/.test(value.trim())) {
        myid = value.trim();
      }
      if (
        !accessToken &&
        /access_token/i.test(key) &&
        value.trim().length >= 8
      ) {
        accessToken = value.trim();
      }
    }
  }

  return {
    ok: Boolean(myid && accessToken),
    myid,
    accessToken,
  };
}

/**
 * Chuẩn hóa từng item tin nhắn từ kết quả gateway.php.
 */
function normalizeChatItem(item: RawGatewayChatItem): ChatworkMessage | null {
  if (item.id === undefined || item.id === null) return null;

  const id = String(item.id).trim();
  if (!id) return null;

  const accountId = String(item.aid ?? item.account_id ?? '').trim();
  const rawTime = Number(item.tm ?? item.send_time ?? 0);
  const sendTime =
    Number.isFinite(rawTime) && rawTime > 1e12
      ? Math.floor(rawTime / 1000)
      : Number.isFinite(rawTime)
        ? Math.floor(rawTime)
        : 0;

  const rawMsg = typeof item.msg === 'string' ? item.msg.trim() : '';

  const isDeleted =
    rawMsg === '[deleted]' ||
    item.dlt === 1 ||
    item.dlt === true ||
    item.is_deleted === true;

  // Tin nhắn hệ thống của Chatwork (vd: [info][dtext:chatroom_mychat_created][/info],
  // thông báo tạo phòng/thêm thành viên...) không thể xóa bằng API delete_chat.
  const isSystem =
    !isDeleted &&
    /^(?:\[info\])?\[dtext:chatroom_[a-z0-9_]+\](?:[\s\S]*?\[\/info\])?$/i.test(
      rawMsg,
    );

  return {
    id,
    accountId,
    sendTime,
    isDeleted,
    isSystem,
  };
}

function isNoTokenError(message?: string): boolean {
  return Boolean(message && /no[\s_-]*token|invalid[\s_-]*token/i.test(message));
}

/**
 * Gửi POST request tới internal gateway của Chatwork kèm pdata={"_t": accessToken}.
 * - Ưu tiên endpoint chuẩn hiện đại: /gateway/<cmd>.php?myid=...&_v=1.80a&_av=5&ln=en&...
 * - Tự động fallback sang /gateway.php?cmd=<cmd>&... nếu gặp 404/405.
 * - Tự động thử kèm query param &_t=... nếu server trả "NO TOKEN".
 */
async function postToChatworkGateway(
  cmd: 'load_chat' | 'load_old_chat' | 'delete_chat',
  myid: string,
  accessToken: string,
  extraQuery: string,
): Promise<{
  ok: boolean;
  statusCode?: number;
  parsed?: RawGatewayResponse;
  error?: string;
}> {
  const baseParams = `myid=${encodeURIComponent(myid)}&${GATEWAY_VERSION_PARAMS}${extraQuery ? `&${extraQuery}` : ''}`;
  const body = `pdata=${encodeURIComponent(JSON.stringify({ _t: accessToken }))}`;
  const headers = {
    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    'X-Requested-With': 'XMLHttpRequest',
    Accept: 'application/json, text/javascript, */*; q=0.01',
  };

  const candidates = [
    `${GATEWAY_DIR_BASE_URL}/${cmd}.php?${baseParams}`,
    `${GATEWAY_LEGACY_URL}?cmd=${cmd}&${baseParams}`,
    `${GATEWAY_DIR_BASE_URL}/${cmd}.php?${baseParams}&_t=${encodeURIComponent(accessToken)}`,
    `${GATEWAY_LEGACY_URL}?cmd=${cmd}&${baseParams}&_t=${encodeURIComponent(accessToken)}`,
  ];

  let lastError = 'Không thể kết nối tới Chatwork gateway.';
  let lastStatusCode: number | undefined;

  for (let i = 0; i < candidates.length; i += 1) {
    const url = candidates[i];
    const response = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers,
      body,
    });

    if (!response.ok) {
      lastStatusCode = response.status;
      if (response.status === 429) {
        return {
          ok: false,
          statusCode: 429,
          error:
            'Chatwork đang giới hạn tần suất (HTTP 429). Vui lòng thử lại sau ít phút.',
        };
      }
      if ((response.status === 404 || response.status === 405) && i < candidates.length - 1) {
        continue;
      }
      return {
        ok: false,
        statusCode: response.status,
        error: `Lỗi gọi Chatwork gateway (HTTP ${response.status}).`,
      };
    }

    const rawText = await response.text();
    let parsed: RawGatewayResponse;
    try {
      parsed = safeParseGatewayJson(rawText);
    } catch {
      return {
        ok: false,
        error:
          'Không thể đọc phản hồi JSON từ Chatwork. Hãy đảm bảo bạn đã đăng nhập Chatwork và tải lại trang (F5).',
      };
    }

    if (parsed.status?.success === false) {
      const msg = parsed.status.message;
      lastError =
        msg ||
        'Chatwork từ chối yêu cầu. Hãy kiểm tra phiên đăng nhập và quyền truy cập Room ID này.';
      if (isNoTokenError(msg) && i < candidates.length - 1) {
        continue;
      }
      return {
        ok: false,
        parsed,
        error: isNoTokenError(msg)
          ? `Chatwork báo lỗi token (${msg}). Hãy tải lại trang Chatwork (F5) rồi thử lại.`
          : lastError,
      };
    }

    return { ok: true, parsed };
  }

  return {
    ok: false,
    statusCode: lastStatusCode,
    error: lastError,
  };
}

/**
 * Gọi internal gateway API của Chatwork để tải 1 trang lịch sử tin nhắn:
 * - Không truyền firstChatId -> load_chat (tải các tin mới nhất)
 * - Có truyền firstChatId    -> load_old_chat (phân trang lùi về quá khứ)
 */
async function fetchChatPage(
  roomId: string,
  myid: string,
  accessToken: string,
  firstChatId?: string,
): Promise<ContentFetchPageResponse> {
  const cmd = firstChatId ? 'load_old_chat' : 'load_chat';
  const extraQuery = firstChatId
    ? `room_id=${encodeURIComponent(roomId)}&first_chat_id=${encodeURIComponent(firstChatId)}`
    : `room_id=${encodeURIComponent(roomId)}&last_chat_id=0&first_chat_id=0&jump_to_chat_id=0&unread_num=0&file=0&desc=1`;

  try {
    const res = await postToChatworkGateway(cmd, myid, accessToken, extraQuery);
    if (!res.ok || !res.parsed) {
      return {
        ok: false,
        messages: [],
        rawCount: 0,
        hasMoreHint: false,
        statusCode: res.statusCode,
        error: res.error || 'Không thể tải danh sách tin nhắn từ Chatwork.',
      };
    }

    const chatList = res.parsed.result?.chat_list ?? [];
    const messages = chatList
      .map(normalizeChatItem)
      .filter((msg): msg is ChatworkMessage => msg !== null);

    return {
      ok: true,
      messages,
      rawCount: chatList.length,
      hasMoreHint: res.parsed.result?.has_old !== false && chatList.length > 0,
    };
  } catch (err) {
    return {
      ok: false,
      messages: [],
      rawCount: 0,
      hasMoreHint: false,
      error:
        err instanceof Error
          ? `Lỗi kết nối tới Chatwork: ${err.message}`
          : 'Lỗi mạng không xác định khi tải tin nhắn.',
    };
  }
}

/**
 * Gọi internal gateway API của Chatwork để xóa 1 tin nhắn (delete_chat).
 */
async function deleteSingleMessage(
  roomId: string,
  myid: string,
  accessToken: string,
  chatId: string,
): Promise<ContentDeleteMessageResponse> {
  const extraQuery = `room_id=${encodeURIComponent(roomId)}&chat_id=${encodeURIComponent(chatId)}`;

  try {
    const res = await postToChatworkGateway(
      'delete_chat',
      myid,
      accessToken,
      extraQuery,
    );
    if (!res.ok) {
      return {
        ok: false,
        statusCode: res.statusCode,
        error: res.error || 'Chatwork từ chối xóa tin nhắn này.',
      };
    }

    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? `Lỗi mạng khi xóa tin nhắn: ${err.message}`
          : 'Lỗi không xác định khi xóa tin nhắn.',
    };
  }
}

/**
 * Tránh đăng ký trùng listener nếu content script được inject động bổ sung.
 */
if (!window.__CW_BULK_DELETER_CONTENT_LOADED__) {
  window.__CW_BULK_DELETER_CONTENT_LOADED__ = true;

  chrome.runtime.onMessage.addListener(
    (
      message: BackgroundToContentMessage,
      _sender,
      sendResponse: (response: unknown) => void,
    ) => {
      switch (message.type) {
        case 'CW_PING': {
          sendResponse({ ok: true });
          return false;
        }

        case 'CW_GET_AUTH_FALLBACK': {
          sendResponse(extractAuthFromDomAndStorage());
          return false;
        }

        case 'CW_FETCH_CHAT_PAGE': {
          void fetchChatPage(
            message.roomId,
            message.myid,
            message.accessToken,
            message.firstChatId,
          ).then(sendResponse);
          return true;
        }

        case 'CW_DELETE_MESSAGE': {
          void deleteSingleMessage(
            message.roomId,
            message.myid,
            message.accessToken,
            message.chatId,
          ).then(sendResponse);
          return true;
        }

        default:
          return false;
      }
    },
  );
}
