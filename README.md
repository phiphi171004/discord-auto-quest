# PIU~PIU Cloud — Discord Quest Web (Render + Supabase)

Bản web cloud tách biệt khỏi bản desktop Electron, lưu trữ dữ liệu trên **Supabase PostgreSQL** và định tuyến **toàn bộ request Discord** qua Global Proxy cấu hình trên giao diện web.

## Kiến trúc
- **Database (`src/db.ts`)**: Kết nối Supabase Transaction Pooler (`port 6543`, SSL `rejectUnauthorized: false`). Tự động khởi tạo 2 bảng `accounts` và `app_settings` khi khởi động.
- **Global Proxy (`src/engine.ts`)**: Mọi endpoint Discord (`/users/@me`, `/quests/@me`, `/enroll`, `/video-progress`, `/heartbeat`, `/claim-reward`, `/auth/login`, `/auth/mfa`, `/experiments`) đi qua `undici` `ProxyAgent` nếu proxy được cấu hình. Hỗ trợ định dạng `http://user:pass@ip:port` và `ip:port:user:pass`.
- **HTTP transport (`src/engine.ts`)**: Các request Discord đi qua `impit` giả lập TLS/HTTP2 của Chrome (`browser: 'chrome'`). Discord đối chiếu fingerprint transport khi xác thực token hCaptcha; `undici` mặc định bị từ chối bằng lỗi `10008 Unknown Message`, còn fingerprint Chromium (desktop dùng `electron.net.request`) được chấp nhận.
- **NoneCap (`src/engine.ts`)**: Tự động giải hCaptcha khi Discord trả `captcha_key` ở bước `claim-reward` hoặc `auth/login`. Hỗ trợ nhiều API key (pool xoay vòng, tự đánh dấu key hết quota/không hợp lệ), lưu trong Supabase và quản lý trên giao diện. Solve dùng đúng `User-Agent` mà request claim sẽ gửi và đi qua Global Proxy (hoặc `NONECAP_PROXY`) để token không lệch IP.
- **Server (`src/server.ts`)**: Bind `0.0.0.0:$PORT`, có `/health` cho Render và lớp bảo vệ HTTP Basic Auth qua biến môi trường `WEB_PASS`.
- **Fallback CAPTCHA**: Nếu chưa có NoneCap key hoặc giải thất bại, giao diện báo `⚠ CẦN CAPTCHA (KIỂM TRA NONECAP)` để người dùng tự xử lý trên Discord chính thức.

## Deploy lên Render
1. Push thư mục `Discord-Auto-Quests-web` lên GitHub repo.
2. Trên [Render](https://render.com) → **New + → Blueprint** (dùng `render.yaml`) hoặc **Web Service** (Runtime: Docker).
3. Khai báo Environment Variables:
   - `DATABASE_URL`: `postgresql://postgres.ctwdisxtmjmtzgssgxou:[YOUR-DATABASE-PASSWORD]@aws-0-ap-northeast-2.pooler.supabase.com:6543/postgres`
   - `WEB_PASS`: mật khẩu bảo vệ trang quản trị (username bất kỳ, password là `WEB_PASS`)
   - `PROXY` *(tùy chọn)*: proxy mặc định ban đầu (sau đó có thể sửa/xóa ngay trên web và lưu trong Supabase).
   - `NONECAP_KEY` *(tùy chọn)*: key NoneCap dự phòng khi chưa thêm key trên giao diện. Nên thêm key trực tiếp trên web để lưu vào Supabase và dùng được pool nhiều key.
   - `NONECAP_PROXY` *(tùy chọn)*: proxy riêng cho NoneCap; bỏ trống để dùng chung Global Proxy.
4. Health Check Path: `/health`.

## Chạy local
```bash
copy .env.example .env
npm install
npm run build
npm start
```
