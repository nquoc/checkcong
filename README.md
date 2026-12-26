# Quản lý Chấm Công & Lọc Ngày Nghỉ (Google Sheets Web App)

Ứng dụng web thuần HTML / CSS / JavaScript kết nối trực tiếp Google Sheets API v4 bằng Service Account (ký JWT RS256 ngay trên trình duyệt bằng Web Crypto API, không cần backend).

## Cơ chế bảo mật Key & Cache
- Repository **không lưu file `config.js` hay `private_key` Google Service Account** (`.gitignore` đã chặn `config.js` và `*.json`).
- Ở lần mở đầu tiên (khi chưa có key trong cache), ứng dụng tự động gọi **Apps Script API** lấy `credentials`, sau đó **lưu cache vào `localStorage`** (`cc_web_sa_json`). Các lần mở/reload tiếp theo sẽ dùng trực tiếp key từ cache mà không cần gọi lại API.
- Có thể bấm **⚙ Cài đặt → 🔄 Gọi API & Lưu Cache** hoặc **Xóa cache & Khôi phục mặc định** bất kỳ lúc nào.

## Tính năng chính
- **Lọc nhanh & kiểm tra ngày nghỉ**:
  - Lọc nhân sự theo tên, khu vực, bộ lọc nhanh **Lọc ngày OFF (`OFF`, `X/2`, `P/2`, `U/2`)**, **Ngày nghỉ & Phép**, đi muộn / về sớm, thiếu check-in/out.
  - Bộ lọc kiểu Excel/Sheets ngay trên tiêu đề cột (`▾`) hỗ trợ chọn nhiều giá trị, sắp xếp A→Z / Z→A và ô lọc theo khu vực (`TP.HCM`, `Bắc`, `Trung`, `Khác`).
  - Lịch trực quan 30 ngày & nút **Copy tóm tắt nghỉ** của nhân sự đang lọc.
- **Chỉnh sửa trực tiếp & hàng loạt (An toàn dữ liệu)**:
  - Sửa từng ô/dòng hoặc sửa hàng loạt nhiều dòng đã chọn.
  - Thêm dòng mới (tự chèn phía trên vùng tổng kết).
  - Xóa nội dung từng ô riêng lẻ (`Xóa ô`), không xóa trắng nguyên dòng tránh bấm nhầm.

## Chạy ở Local
Mở trực tiếp `index.html` hoặc chạy static server:
```bash
python -m http.server 8765
```
Nếu muốn dùng file `config.js` riêng ở local, copy `config.example.js` thành `config.js`.
