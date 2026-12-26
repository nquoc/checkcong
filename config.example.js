// Copy file này thành config.js khi chạy local,
// hoặc dán Service Account JSON trực tiếp trong mục ⚙ Cài đặt trên giao diện web.
window.APP_CONFIG = {
  DEFAULT_SPREADSHEET_ID: "YOUR_SPREADSHEET_ID_HERE",
  DEFAULT_SERVICE_ACCOUNT: {
    type: "service_account",
    project_id: "your-project-id",
    private_key_id: "your-private-key-id",
    private_key: "-----BEGIN PRIVATE KEY-----\nYOUR_PRIVATE_KEY\n-----END PRIVATE KEY-----\n",
    client_email: "your-service-account@your-project-id.iam.gserviceaccount.com",
    client_id: "your-client-id",
    auth_uri: "https://accounts.google.com/o/oauth2/auth",
    token_uri: "https://oauth2.googleapis.com/token",
  },
};
