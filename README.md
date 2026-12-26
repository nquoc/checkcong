# Quản lý Chấm Công & Lọc Ngày Nghỉ (Google Sheets Web App)

Ứng dụng web thuần HTML / CSS / JavaScript kết nối trực tiếp Google Sheets API v4 bằng Service Account (ký JWT RS256 ngay trên trình duyệt bằng Web Crypto API, không cần backend).

## Tính năng chính
- **Lọc nhanh & kiểm tra ngày nghỉ**:
  - Lọc nhân sự theo tên, khu vực, bộ lọc nhanh **Lọc ngày OFF (`OFF`, `X/2`, `P/2`, `U/2`)**, **Ngày nghỉ & Phép**, đi muộn / về sớm, thiếu check-in/out.
  - Bộ lọc kiểu Excel/Sheets ngay trên tiêu đề cột (`▾`) hỗ trợ chọn nhiều giá trị, sắp xếp A→Z / Z→A và ô lọc theo khu vực (`TP.HCM`, `Bắc`, `Trung`, `Khác`).
  - Lịch trực quan 30 ngày & nút **Copy tóm tắt nghỉ** của nhân sự đang lọc.
- **Chỉnh sửa trực tiếp & hàng loạt (An toàn dữ liệu)**:
  - Sửa từng ô/dòng hoặc sửa hàng loạt nhiều dòng đã chọn.
  - Thêm dòng mới (tự chèn phía trên vùng tổng kết).
  - Xóa nội dung từng ô riêng lẻ (`Xóa ô`), không xóa trắng nguyên dòng tránh bấm nhầm.

## Cấu hình & Chạy

### Cách 1: Cấu hình trực tiếp trên giao diện (Khuyên dùng khi clone hoặc mở qua GitHub Pages)
1. Mở `index.html` trên trình duyệt (hoặc chạy `python -m http.server 8765`).
2. Bấm **⚙ Cài đặt**, nhập:
   - **Google Spreadsheet ID**
   - Nạp file `.json` hoặc dán nội dung **Service Account JSON**
3. Bấm **Lưu & Kết nối lại** (thông tin được lưu cục bộ trong `localStorage` của trình duyệt).

### Cách 2: Dùng file `config.js` khi chạy local
1. Copy `config.example.js` thành `config.js`.
2. Điền `DEFAULT_SPREADSHEET_ID` và `DEFAULT_SERVICE_ACCOUNT`.
3. Mở `index.html` trực tiếp. File `config.js` đã được thêm vào `.gitignore` để không lộ private key lên Git.
