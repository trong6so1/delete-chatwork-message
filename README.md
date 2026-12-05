# Chatwork Bulk Message Deleter (Chrome Extension - Manifest V3)

Chrome Extension (Manifest V3) viết bằng **TypeScript + Vite + Tailwind CSS** giúp quét lịch sử, thống kê và xóa tin nhắn hàng loạt của bạn trên Chatwork (`https://www.chatwork.com/*`) một cách an toàn.

## Tính năng nổi bật

- **Tự động xác thực phiên Chatwork:** Tự lấy `myid` và `ACCESS_TOKEN` từ tab Chatwork đang mở (qua `MAIN` world + fallback DOM/script trong `content.ts`) để gọi trực tiếp internal gateway API (`gateway.php`), không cần xin API Token thủ công.
- **Trích xuất & Validate Room URL bằng Regex:** Nhập URL dạng `https://www.chatwork.com/#!rid123456789` (hoặc nhấn **"Lấy từ tab mở"**), tự động kiểm tra định dạng và tách `room_id`.
- **Quét lịch sử & thống kê:** Tải toàn bộ lịch sử tin nhắn trong room (phân trang `load_chat` / `load_old_chat`, xử lý an toàn ID tin nhắn 64-bit) và hiển thị:
  - Tổng số tin nhắn trong room
  - Tổng số tin nhắn của bản thân (`account_id === myid`)
- **Xóa tất cả tin nhắn của tôi:** Có hộp thoại xác nhận trước khi thực thi.
- **Xóa theo khoảng ngày (`Từ ngày` – `Đến ngày`):** Validate `Từ ngày <= Đến ngày`, lọc tin nhắn có `send_time` từ `00:00:00` ngày bắt đầu đến `23:59:59` ngày kết thúc (theo giờ địa phương), xem trước số tin nhắn khớp trước khi xóa.
- **Chống Rate-Limit & Dừng khẩn cấp:** Hàng đợi chạy tuần tự với độ trễ ngẫu nhiên `800ms – 1500ms` giữa mỗi request xóa (tự động backoff nếu gặp HTTP 429), cập nhật tiến độ real-time trên Popup (`Đang xóa: 15/120 tin nhắn...`) và nút **Dừng ngay (Stop/Cancel)** có hiệu lực tức thì.

## Cấu trúc dự án

```text
delete-chatwork-message/
├── manifest.json                 # Cấu hình Chrome Extension Manifest V3
├── popup.html                    # Giao diện Popup 380px
├── package.json                  # Dependencies & npm scripts
├── tsconfig.json                 # Cấu hình TypeScript (strict)
├── vite.config.ts                # Build popup, background (ESM) & content (IIFE)
├── tailwind.config.js            # Cấu hình Tailwind CSS
├── postcss.config.js             # Cấu hình PostCSS
├── public/
│   └── icons/                    # Icon PNG (16x16, 48x48, 128x128)
└── src/
    ├── types/messages.ts         # Định nghĩa kiểu dữ liệu & message contract
    ├── utils/chatwork.ts         # Regex URL, lọc ngày, random delay, BigInt ID
    ├── content/content.ts        # Gọi internal gateway.php & fallback auth
    ├── background/background.ts  # Service Worker điều phối quét & queue xóa
    └── popup/
        ├── popup.ts              # Logic điều khiển UI Popup & đồng bộ real-time
        └── styles.css            # Tailwind CSS & hiệu ứng thanh tiến trình
```

## Hướng dẫn cài đặt & Build

### Bước 1: Yêu cầu môi trường
- Cài đặt **Node.js** (khuyến nghị bản LTS v18 trở lên, tải tại [nodejs.org](https://nodejs.org/)).

### Bước 2: Cài đặt thư viện & Build dự án
Mở Terminal (PowerShell / Command Prompt) tại thư mục dự án và chạy:

```bash
npm install
npm run build
```

Sau khi chạy xong, toàn bộ mã nguồn Extension hoàn chỉnh sẽ được xuất ra thư mục `dist/` gồm:
- `dist/manifest.json`
- `dist/popup.html`
- `dist/background.js`
- `dist/content.js` (bundle dạng IIFE độc lập)
- `dist/assets/*` & `dist/icons/*`

*(Trong quá trình phát triển, bạn có thể chạy `npm run dev` để tự động rebuild khi sửa code).*

## Hướng dẫn Load Unpacked vào Chrome / Edge

1. Mở trình duyệt Chrome và truy cập: `chrome://extensions/` (hoặc `edge://extensions/` trên Microsoft Edge).
2. Bật công tắc **Chế độ dành cho nhà phát triển (Developer mode)** ở góc trên bên phải.
3. Nhấn nút **Tải tiện ích đã giải nén (Load unpacked)**.
4. Chọn thư mục **`dist`** bên trong dự án `delete-chatwork-message`.
5. Ghim (Pin) icon **Chatwork Message Deleter** lên thanh công cụ trình duyệt để tiện sử dụng.

## Hướng dẫn sử dụng nhanh

1. Mở một tab `https://www.chatwork.com/` và đăng nhập tài khoản của bạn.
2. Mở Popup của Extension, nhập URL Room Chatwork (hoặc bấm **"Lấy từ tab mở"**).
3. Bấm **"Quét tin nhắn"** để tải và thống kê số tin nhắn.
4. Chọn **"Xóa tất cả tin nhắn của tôi"** hoặc chọn khoảng `Từ ngày` – `Đến ngày` rồi bấm **"Xóa theo ngày"**.
5. Có thể bấm **"Dừng ngay (Stop / Cancel)"** bất cứ lúc nào để ngắt tiến trình.
