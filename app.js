(() => {
  "use strict";

  const STORAGE_KEYS = {
    SPREADSHEET_ID: "cc_web_spreadsheet_id",
    SA_JSON: "cc_web_sa_json",
    API_URL: "cc_web_api_url",
    LAST_SHEET: "cc_web_last_sheet",
    THEME: "cc_web_theme",
  };

  const DEFAULT_SPREADSHEET_ID = "1mEuMm3Pntsn3HenWQ33aNlRG50W9daVM5HjrV9pmxY8";
  const DEFAULT_CREDENTIALS_API_URL =
    "https://script.google.com/macros/s/AKfycbwHmR0xSG4uZrBdyPrv-lypX5qjP1bOC2Ca1_8vY1oRfIAe_LeFnJa7wAWrGzCmPrU/exec?apiKey=my_secret_token_2026";

  const CONG_OPTIONS = ["X", "X/2", "OFF", "P", "P/2", "XP", "XU", "PU", "U", "U/2", "L", "CĐ", "WFH", ""];
  const OFF_VALUE_CODES = new Set(["OFF", "X/2", "P/2", "U/2"]);
  const LEAVE_VALUE_CODES = new Set(["P", "P/2", "XP", "PU"]);

  const state = {
    spreadsheetId: "",
    apiUrl: "",
    serviceAccount: null,
    token: null,
    tokenExpiresAt: 0,
    sheets: [],
    currentSheet: null, // { title, sheetId }
    headers: [],
    colMap: {},
    rows: [], // detail rows only
    detailEndRow: 1, // last row number of detail block (1-indexed)
    summaryStartRow: null, // row number where summary starts (1-indexed)
    bottomSummary: null, // parsed bottom summary block (e.g. B533:Q551)
    filteredRows: [],
    selectedRows: new Set(),
    quickMode: "all",
    columnFilters: {}, // { colKey: Set<string> }
    numericFilters: {}, // { colKey: { op, val1, val2 } }
    sortState: null, // { colKey, dir: 'asc' | 'desc' }
    activeFilterCol: null,
    activeFilterDraft: new Set(),
  };

  const $ = (id) => document.getElementById(id);

  // ==========================
  // Toast & Status Helpers
  // ==========================
  function showToast(message, type = "info") {
    const el = document.createElement("div");
    el.className = `toast ${type === "success" ? "toast-success" : type === "error" ? "toast-error" : ""}`;
    el.textContent = message;
    $("toastContainer").appendChild(el);
    setTimeout(() => el.remove(), 4200);
  }

  function setAuthBadge(text, status) {
    const badge = $("authStatusBadge");
    badge.textContent = text;
    badge.className = `status-pill status-${status}`;
  }

  function applyTheme(theme) {
    const isDark = theme === "dark";
    if (isDark) {
      document.documentElement.setAttribute("data-theme", "dark");
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
    const btn = $("btnThemeToggle");
    if (btn) {
      btn.textContent = isDark ? "☀️ Sáng" : "🌙 Tối";
      btn.title = isDark ? "Chuyển sang giao diện Sáng (Light)" : "Chuyển sang giao diện Tối (Dark)";
    }
    try {
      localStorage.setItem(STORAGE_KEYS.THEME, isDark ? "dark" : "light");
    } catch {}
  }

  function initTheme() {
    let saved = "light";
    try {
      saved = localStorage.getItem(STORAGE_KEYS.THEME) || "light";
    } catch {}
    applyTheme(saved === "dark" ? "dark" : "light");
  }

  function colIndexToLetter(idx) {
    let s = "";
    let n = idx;
    while (n >= 0) {
      s = String.fromCharCode((n % 26) + 65) + s;
      n = Math.floor(n / 26) - 1;
    }
    return s;
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // ==========================
  // Service Account JWT Auth (Pure Web Crypto API)
  // ==========================
  function base64UrlEncode(input) {
    const bytes = typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
    let binary = "";
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function pemToArrayBuffer(pem) {
    const clean = pem
      .replace(/-----BEGIN PRIVATE KEY-----/g, "")
      .replace(/-----END PRIVATE KEY-----/g, "")
      .replace(/\s+/g, "");
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes.buffer;
  }

  async function getAccessToken(forceRefresh = false) {
    const now = Math.floor(Date.now() / 1000);
    if (!forceRefresh && state.token && now < state.tokenExpiresAt - 120) {
      return state.token;
    }

    const sa = state.serviceAccount;
    if (!sa || !sa.client_email || !sa.private_key) {
      throw new Error("Chưa cấu hình Service Account hợp lệ.");
    }

    setAuthBadge("Đang ký JWT...", "loading");

    const header = { alg: "RS256", typ: "JWT" };
    const payload = {
      iss: sa.client_email,
      scope: "https://www.googleapis.com/auth/spreadsheets",
      aud: sa.token_uri || "https://oauth2.googleapis.com/token",
      exp: now + 3600,
      iat: now,
    };

    const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
    const keyBuffer = pemToArrayBuffer(sa.private_key);
    const cryptoKey = await window.crypto.subtle.importKey(
      "pkcs8",
      keyBuffer,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"]
    );

    const signature = await window.crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      cryptoKey,
      new TextEncoder().encode(signingInput)
    );

    const jwt = `${signingInput}.${base64UrlEncode(signature)}`;
    const tokenUrl = sa.token_uri || "https://oauth2.googleapis.com/token";

    const resp = await fetch(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `grant_type=${encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer")}&assertion=${encodeURIComponent(jwt)}`,
    });

    const data = await resp.json();
    if (!resp.ok || !data.access_token) {
      throw new Error(data.error_description || data.error || "Không lấy được Access Token từ Google.");
    }

    state.token = data.access_token;
    state.tokenExpiresAt = now + (data.expires_in || 3600);
    setAuthBadge(`Đã kết nối (${sa.client_email.split("@")[0]})`, "ok");
    return state.token;
  }

  async function sheetsRequest(path, options = {}) {
    const token = await getAccessToken();
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${state.spreadsheetId}${path}`;
    const resp = await fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(options.headers || {}),
      },
    });
    const text = await resp.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    if (!resp.ok) {
      const msg = json?.error?.message || `HTTP ${resp.status}`;
      if (resp.status === 403 || msg.toLowerCase().includes("does not have permission")) {
        const email = state.serviceAccount?.client_email || "Service Account";
        throw new Error(
          `Không có quyền ghi lên Google Sheet (${msg}). Hãy mở Google Sheet → Chia sẻ (Share) → cấp quyền "Người chỉnh sửa (Editor)" cho: ${email}`
        );
      }
      throw new Error(msg);
    }
    return json;
  }

  // ==========================
  // Load Config, API Credentials Cache & Sheets
  // ==========================
  function normalizeServiceAccount(raw) {
    if (!raw || typeof raw !== "object") return null;
    const candidate = raw.credentials && typeof raw.credentials === "object" ? raw.credentials : raw;
    if (!candidate.client_email || !candidate.private_key) return null;
    return {
      ...candidate,
      token_uri: candidate.token_uri || "https://oauth2.googleapis.com/token",
    };
  }

  async function fetchCredentialsFromApi(apiUrl, saveToCache = true) {
    const url = (apiUrl || "").trim();
    if (!url) throw new Error("Chưa nhập URL API lấy key.");

    const resp = await fetch(url, { method: "GET" });
    const text = await resp.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new Error("Phản hồi từ API không phải JSON hợp lệ.");
    }
    if (!resp.ok || json.status === "error") {
      throw new Error(json.message || json.error || `HTTP ${resp.status}`);
    }

    const sa = normalizeServiceAccount(json);
    if (!sa) {
      throw new Error("API không trả về credentials (client_email / private_key) hợp lệ.");
    }

    if (saveToCache) {
      localStorage.setItem(STORAGE_KEYS.SA_JSON, JSON.stringify(sa));
      localStorage.setItem(STORAGE_KEYS.API_URL, url);
    }
    state.apiUrl = url;
    state.serviceAccount = sa;
    state.token = null;
    state.tokenExpiresAt = 0;
    return sa;
  }

  function loadConfig() {
    const savedId = localStorage.getItem(STORAGE_KEYS.SPREADSHEET_ID);
    const savedApiUrl = localStorage.getItem(STORAGE_KEYS.API_URL);
    const savedSa = localStorage.getItem(STORAGE_KEYS.SA_JSON);

    state.spreadsheetId = savedId || window.APP_CONFIG?.DEFAULT_SPREADSHEET_ID || DEFAULT_SPREADSHEET_ID;
    state.apiUrl = savedApiUrl || window.APP_CONFIG?.DEFAULT_CREDENTIALS_API_URL || DEFAULT_CREDENTIALS_API_URL;
    if (savedSa) {
      try {
        state.serviceAccount = normalizeServiceAccount(JSON.parse(savedSa));
      } catch {
        state.serviceAccount = normalizeServiceAccount(window.APP_CONFIG?.DEFAULT_SERVICE_ACCOUNT);
      }
    } else {
      state.serviceAccount = normalizeServiceAccount(window.APP_CONFIG?.DEFAULT_SERVICE_ACCOUNT);
    }
  }

  function pickDefaultSheet(sheets) {
    const saved = localStorage.getItem(STORAGE_KEYS.LAST_SHEET);
    if (saved && sheets.some((s) => s.title === saved)) return saved;

    // Prefer "Chi tiết công MN (Tỉnh & HCM) T<highest>"
    const detailSheets = sheets.filter((s) => s.title.toLowerCase().includes("chi tiết công mn"));
    if (detailSheets.length > 0) {
      detailSheets.sort((a, b) => {
        const ma = a.title.match(/T(\d+)/i);
        const mb = b.title.match(/T(\d+)/i);
        const na = ma ? parseInt(ma[1], 10) : -1;
        const nb = mb ? parseInt(mb[1], 10) : -1;
        return nb - na;
      });
      return detailSheets[0].title;
    }
    return sheets[0]?.title || "";
  }

  async function initLoadSpreadsheet() {
    try {
      if ((!state.serviceAccount?.client_email || !state.serviceAccount?.private_key) && state.apiUrl) {
        setAuthBadge("Đang gọi API lấy key...", "loading");
        await fetchCredentialsFromApi(state.apiUrl, true);
        showToast("Đã lấy Service Account key từ API và lưu vào cache.", "success");
      }

      if (!state.spreadsheetId || !state.serviceAccount?.client_email || !state.serviceAccount?.private_key) {
        setAuthBadge("Chưa cấu hình Service Account", "err");
        $("sheetTitleBadge").textContent = "Chưa kết nối";
        $("tableBody").innerHTML =
          '<tr><td colspan="13" class="empty-cell">Chưa có cấu hình Google Sheets / Service Account. Hãy bấm <strong>⚙ Cài đặt</strong> để nhập Spreadsheet ID, API URL hoặc Service Account JSON.</td></tr>';
        $("sSpreadsheetId").value = state.spreadsheetId || "";
        $("sApiUrl").value = state.apiUrl || "";
        $("sSaJson").value = state.serviceAccount ? JSON.stringify(state.serviceAccount, null, 2) : "";
        $("settingsModal").classList.remove("hidden");
        return;
      }

      setAuthBadge("Đang tải danh sách sheet...", "loading");
      const meta = await sheetsRequest("?fields=properties.title,sheets.properties(sheetId,title,gridProperties)");
      $("sheetTitleBadge").textContent = meta.properties?.title || state.spreadsheetId;

      state.sheets = (meta.sheets || []).map((s) => ({
        sheetId: s.properties.sheetId,
        title: s.properties.title,
        rowCount: s.properties.gridProperties?.rowCount || 1000,
        colCount: s.properties.gridProperties?.columnCount || 32,
      }));

      // Show detail sheets first, then others
      const sorted = [...state.sheets].sort((a, b) => {
        const aIsDetail = a.title.toLowerCase().includes("chi tiết công") ? 0 : 1;
        const bIsDetail = b.title.toLowerCase().includes("chi tiết công") ? 0 : 1;
        return aIsDetail - bIsDetail;
      });

      const select = $("sheetSelect");
      select.innerHTML = sorted
        .map((s) => `<option value="${escapeHtml(s.title)}">${escapeHtml(s.title)}</option>`)
        .join("");

      const defaultTitle = pickDefaultSheet(state.sheets);
      select.value = defaultTitle;
      await loadSheetData(defaultTitle);
    } catch (err) {
      console.error(err);
      setAuthBadge(`Lỗi kết nối: ${err.message}`, "err");
      showToast(`Lỗi kết nối: ${err.message}`, "error");
    }
  }

  // ==========================
  // Header & Row Parsing
  // ==========================
  function buildColMap(headers) {
    const norm = headers.map((h) => h.toLowerCase().trim());
    const findIdx = (patterns) => {
      // 1. Exact match first
      for (const p of patterns) {
        const idx = norm.findIndex((h) => h === p);
        if (idx !== -1) return idx;
      }
      // 2. Fallback to substring match
      for (const p of patterns) {
        const idx = norm.findIndex((h) => h.includes(p));
        if (idx !== -1) return idx;
      }
      return -1;
    };

    return {
      stt: 0,
      name: findIdx(["họ và tên", "họ tên"]),
      mnv: findIdx(["ma nv", "mã nv", "mnv"]),
      weekday: findIdx(["thứ"]),
      day: findIdx(["ngày"]),
      inTime: findIdx(["in sớm nhất", "vào"]),
      outTime: findIdx(["out trễ nhất", "ra"]),
      totalHours: findIdx(["tổng thời gian làm việc", "tổng giờ"]),
      actCount: findIdx(["số act"]),
      aiLate: findIdx(["ai check đi muộn"]),
      aiEarly: findIdx(["ai check về sớm"]),
      penalty: findIdx(["phạt thời gian"]),
      cong: findIdx(["chấm công"]),
      note: findIdx(["ghi chú"]),
      check: findIdx(["check"]),
      explain: findIdx(["giải trình"]),
      explainRes: findIdx(["kết qủa", "kết quả"]),
      manConfirm: findIdx(["man xác nhận"]),
    };
  }

  function extractArea(name) {
    if (!name) return "";
    const parts = name.split("-").map((x) => x.trim());
    const last = parts[parts.length - 1] || "";
    if (["CTO", "LĐG", "BĐH", "GLI", "VTU", "DLK", "SGN"].includes(last)) return last;
    if (name.includes("Customer Success")) return "SGN";
    return "";
  }

  function parseBottomSummaryBlock(valRows, startIdx, baseRowOffset = 1) {
    if (!valRows || startIdx < 0 || startIdx >= valRows.length) return null;

    let headerIdx = -1;
    let quotaOff = "";

    for (let i = startIdx; i < Math.min(valRows.length, startIdx + 10); i++) {
      const vr = valRows[i] || [];
      const colA = String(vr[0] || "").trim();
      const colB = String(vr[1] || "").trim();
      const colG = String(vr[6] || "").trim();
      const colH = String(vr[7] || "").trim();
      if (colG === "TỔNG OFF" && colH) {
        quotaOff = colH;
      }
      if (colA === "STT" || colB === "Tên NS") {
        headerIdx = i;
        break;
      }
    }

    if (headerIdx === -1) return null;

    const headerRow = valRows[headerIdx] || [];
    const maxColIdx = Math.min(Math.max(headerRow.length - 1, 16), 16); // up to col Q (index 16)
    const blockRows = [];
    let totalRow = null;
    let endIdx = headerIdx;

    for (let i = headerIdx + 1; i < valRows.length; i++) {
      const vr = valRows[i] || [];
      const colA = String(vr[0] || "").trim();
      const colB = String(vr[1] || "").trim();
      const hasAny = vr.slice(0, maxColIdx + 1).some((c) => String(c || "").trim() !== "");

      if (!hasAny) {
        if (totalRow || blockRows.length > 0) break;
        continue;
      }
      if (colB.startsWith("BẢNG NGÀY CÔNG")) break;

      endIdx = i;
      if (colB.toUpperCase() === "TỔNG CỘNG" || colA.toUpperCase() === "TỔNG CỘNG") {
        totalRow = { rowNumber: baseRowOffset + i, raw: vr };
        break;
      }

      blockRows.push({
        rowNumber: baseRowOffset + i,
        stt: colA,
        name: colB,
        mnv: String(vr[2] || "").trim(),
        area: extractArea(colB),
        raw: vr,
      });
    }

    // Keep columns B (1) .. Q (16) that have header or at least one non-empty value
    const colIndices = [];
    for (let c = 1; c <= maxColIdx; c++) {
      const hdr = String(headerRow[c] || "").trim();
      const hasBody =
        blockRows.some((r) => String(r.raw[c] || "").trim() !== "") ||
        (totalRow && String(totalRow.raw[c] || "").trim() !== "");
      if (hdr || hasBody) {
        colIndices.push(c);
      }
    }

    const columns = colIndices.map((c) => ({
      colIdx: c,
      colLetter: colIndexToLetter(c),
      header: String(headerRow[c] || "").trim() || colIndexToLetter(c),
    }));

    const startRow = baseRowOffset + headerIdx;
    const endRow = baseRowOffset + endIdx;

    return {
      startRow,
      endRow,
      rangeLabel: `B${startRow}:Q${endRow}`,
      quotaOff,
      columns,
      rows: blockRows.map((r) => ({
        rowNumber: r.rowNumber,
        stt: r.stt,
        name: r.name,
        mnv: r.mnv,
        area: r.area,
        cells: colIndices.map((c) => String(r.raw[c] ?? "").trim()),
      })),
      totalRow: totalRow
        ? {
            rowNumber: totalRow.rowNumber,
            cells: colIndices.map((c) => String(totalRow.raw[c] ?? "").trim()),
          }
        : null,
    };
  }

  async function refreshBottomSummaryOnly() {
    if (!state.currentSheet || !state.bottomSummary) return;
    const bs = state.bottomSummary;
    const qStart = Math.max(1, bs.startRow - 1);
    const range = encodeURIComponent(`'${state.currentSheet.title}'!A${qStart}:Q${bs.endRow}`);
    try {
      const res = await sheetsRequest(`/values/${range}?valueRenderOption=FORMATTED_VALUE`);
      const parsed = parseBottomSummaryBlock(res.values || [], 0, qStart);
      if (parsed) {
        state.bottomSummary = parsed;
        renderBottomSummary();
      }
    } catch (err) {
      console.warn("Refresh bottom summary failed:", err);
    }
  }

  async function loadSheetData(sheetTitle) {
    const sheetObj = state.sheets.find((s) => s.title === sheetTitle);
    if (!sheetObj) return;
    state.currentSheet = sheetObj;
    state.selectedRows.clear();
    localStorage.setItem(STORAGE_KEYS.LAST_SHEET, sheetTitle);

    $("tableBody").innerHTML = `<tr><td colspan="13" class="empty-state">Đang tải dữ liệu "${escapeHtml(sheetTitle)}"...</td></tr>`;

    const maxCols = Math.min(Math.max(sheetObj.colCount, 24), 32);
    const endColLetter = colIndexToLetter(maxCols - 1);
    const range = encodeURIComponent(`'${sheetTitle}'!A1:${endColLetter}${Math.min(sheetObj.rowCount, 1200)}`);

    const [valRes, formRes] = await Promise.all([
      sheetsRequest(`/values/${range}?valueRenderOption=FORMATTED_VALUE`),
      sheetsRequest(`/values/${range}?valueRenderOption=FORMULA`),
    ]);

    const valRows = valRes.values || [];
    const formRows = formRes.values || [];

    state.headers = (valRows[0] || []).map((x) => String(x || "").trim());
    state.colMap = buildColMap(state.headers);

    const parsed = [];
    let endDetailRow = 1;
    let summaryStartRow = null;
    let summaryStartIdx = -1;
    const cm = state.colMap;

    for (let i = 1; i < valRows.length; i++) {
      const rNum = i + 1;
      const vr = valRows[i] || [];
      const fr = formRows[i] || [];

      const colA = String(vr[0] || "").trim();
      const colB = String(vr[cm.name >= 0 ? cm.name : 1] || "").trim();
      const colG = String(vr[6] || "").trim();

      // Detect start of summary section ("TỔNG OFF", "STT", "BẢNG NGÀY CÔNG", "TỔNG CỘNG")
      if (
        colA === "STT" ||
        colB === "Tên NS" ||
        colB === "TỔNG CỘNG" ||
        colB.startsWith("BẢNG NGÀY CÔNG") ||
        colG === "TỔNG OFF"
      ) {
        summaryStartRow = rNum;
        summaryStartIdx = i;
        break;
      }

      const hasAnyData = vr.some((c) => String(c || "").trim() !== "");
      if (!hasAnyData) {
        continue;
      }

      // If no name & not employee daily row (e.g. blank rows before summary), skip
      if (!colB) continue;

      const getV = (idx) => (idx >= 0 && idx < vr.length ? String(vr[idx] ?? "").trim() : "");
      const getF = (idx) => (idx >= 0 && idx < fr.length ? String(fr[idx] ?? "") : "");

      // Skip dummy 31st day row in 30-day months (e.g. Nov in T12 cycle: In=0:00, Out=0:00, Cong="", Note="")
      const rowDay = getV(cm.day);
      const rowCong = getV(cm.cong);
      const rowIn = getV(cm.inTime);
      const rowNote = getV(cm.note);
      if (rowDay === "31" && !rowCong && (!rowIn || rowIn === "0:00") && !rowNote) {
        endDetailRow = rNum;
        continue;
      }

      endDetailRow = rNum;

      parsed.push({
        rowNumber: rNum,
        rawValues: vr,
        rawFormulas: fr,
        stt: getV(cm.stt),
        name: getV(cm.name),
        mnv: getV(cm.mnv),
        area: extractArea(getV(cm.name)),
        weekday: getV(cm.weekday),
        day: getV(cm.day),
        inTime: getV(cm.inTime),
        outTime: getV(cm.outTime),
        totalHours: getV(cm.totalHours),
        actCount: getV(cm.actCount),
        aiLate: getV(cm.aiLate),
        aiEarly: getV(cm.aiEarly),
        penalty: getV(cm.penalty),
        cong: getV(cm.cong),
        note: getV(cm.note),
        check: getV(cm.check),
        explain: getV(cm.explain),
        explainRes: getV(cm.explainRes),
        manConfirm: getV(cm.manConfirm),
      });
    }

    state.rows = parsed;
    state.detailEndRow = endDetailRow;
    state.summaryStartRow = summaryStartRow;
    state.bottomSummary = summaryStartIdx >= 0 ? parseBottomSummaryBlock(valRows, summaryStartIdx, 1) : null;
    state.columnFilters = {};
    state.numericFilters = {};
    state.sortState = null;

    populateFilterDropdowns();
    applyFilters();
    setAuthBadge(`Đã tải ${parsed.length} dòng (${sheetTitle})`, "ok");
  }

  function populateFilterDropdowns() {
    const empSelect = $("filterEmployee");
    const prevEmp = empSelect.value;
    const names = [];
    const seenNames = new Set();
    const areas = new Set();
    const days = [];
    const seenDays = new Set();

    for (const r of state.rows) {
      if (r.name && !seenNames.has(r.name)) {
        seenNames.add(r.name);
        names.push(r.name);
      }
      if (r.area) areas.add(r.area);
      if (r.day && !seenDays.has(r.day)) {
        seenDays.add(r.day);
        days.push(r.day);
      }
    }

    empSelect.innerHTML =
      `<option value="">-- Tất cả nhân sự (${names.length}) --</option>` +
      names.map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join("");
    if (seenNames.has(prevEmp)) empSelect.value = prevEmp;

    $("employeeNamesList").innerHTML = names.map((n) => `<option value="${escapeHtml(n)}"></option>`).join("");

    const areaSelect = $("filterArea");
    const prevArea = areaSelect.value;
    areaSelect.innerHTML =
      `<option value="">Tất cả khu vực</option>` +
      Array.from(areas)
        .sort()
        .map((a) => `<option value="${escapeHtml(a)}">${escapeHtml(a)}</option>`)
        .join("");
    if (areas.has(prevArea)) areaSelect.value = prevArea;

    const daySelect = $("filterDay");
    const prevDay = daySelect.value;
    daySelect.innerHTML =
      `<option value="">Tất cả ngày</option>` +
      days.map((d) => `<option value="${escapeHtml(d)}">Ngày ${escapeHtml(d)}</option>`).join("");
    if (seenDays.has(prevDay)) daySelect.value = prevDay;
  }

  // ==========================
  // Filtering & Mode Classification
  // ==========================
  function matchesMode(r, mode) {
    const c = r.cong.toUpperCase();
    const pen = parseFloat(r.penalty) || 0;
    const late = parseFloat(r.aiLate) || 0;
    const early = parseFloat(r.aiEarly) || 0;

    switch (mode) {
      case "off_leave":
        return ["OFF", "P", "P/2", "XP", "XU", "PU", "X/2", "U", "U/2", "L", "L/2", "CĐ", "CĐ/2", ""].includes(c);
      case "has_off":
        return OFF_VALUE_CODES.has(c);
      case "only_off":
        return c === "OFF";
      case "only_leave":
        return ["P", "P/2", "XP", "PU", "L", "L/2", "CĐ", "CĐ/2", "U", "U/2", "XU"].includes(c);
      case "only_half":
        return ["X/2", "XP", "XU", "P/2", "U/2"].includes(c);
      case "only_work":
        return c === "X";
      case "late_early":
        return pen > 0 || late > 0 || early > 0;
      case "has_note":
        return r.note.trim() !== "";
      case "check_warn": {
        const chk = r.check.toUpperCase();
        return chk.includes("TRỐNG") || chk.includes("THIẾU") || chk.includes("KHÔNG CÓ");
      }
      default:
        return true;
    }
  }

  function getBaseFilteredRows() {
    const emp = $("filterEmployee").value;
    const area = $("filterArea").value;
    const day = $("filterDay").value;
    const q = $("filterSearch").value.trim().toLowerCase();

    return state.rows.filter((r) => {
      if (emp && r.name !== emp) return false;
      if (area && r.area !== area) return false;
      if (day && r.day !== day) return false;
      if (q) {
        const hay = `${r.name} ${r.mnv} ${r.day} ${r.weekday} ${r.cong} ${r.note} ${r.check} ${r.explain} ${r.explainRes}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  const NUMERIC_FILTER_COLS = new Set(["aiLate", "aiEarly", "penalty", "hoursAct", "timeRange", "rowNumber", "dateLabel"]);
  const AI_PENALTY_COLS = new Set(["aiLate", "aiEarly", "penalty"]);
  const TIME_FILTER_COLS = new Set(["hoursAct", "timeRange"]);

  function parseTimeToMinutes(rawStr) {
    const clean = String(rawStr ?? "").trim();
    if (!clean) return null;
    const colonMatch = clean.match(/^(\d{1,3})\s*:\s*(\d{1,2})(?::\d{1,2})?$/);
    if (colonMatch) {
      const h = parseInt(colonMatch[1], 10);
      const m = parseInt(colonMatch[2], 10);
      if (m >= 0 && m < 60) return h * 60 + m;
      return null;
    }
    const hMatch = clean.match(/^(\d{1,3})\s*h\s*(\d{0,2})$/i);
    if (hMatch) {
      const h = parseInt(hMatch[1], 10);
      const m = hMatch[2] ? parseInt(hMatch[2], 10) : 0;
      if (m >= 0 && m < 60) return h * 60 + m;
      return null;
    }
    const num = parseFloat(clean);
    return Number.isFinite(num) ? Math.round(num * 60) : null;
  }

  function parseFilterInputVal(rawStr, colKey) {
    const clean = String(rawStr ?? "").trim();
    if (!clean) return NaN;
    if (TIME_FILTER_COLS.has(colKey)) {
      const mins = parseTimeToMinutes(clean);
      return mins === null ? NaN : mins;
    }
    return parseFloat(clean);
  }

  function getNumericMetric(r, colKey) {
    if (colKey === "hoursAct") {
      return parseTimeToMinutes(r.totalHours);
    }
    if (colKey === "timeRange") {
      return parseTimeToMinutes(r.inTime);
    }
    let raw = "";
    switch (colKey) {
      case "aiLate":
        raw = r.aiLate;
        break;
      case "aiEarly":
        raw = r.aiEarly;
        break;
      case "penalty":
        raw = r.penalty;
        break;
      case "rowNumber":
        return r.rowNumber;
      case "dateLabel":
        raw = r.day;
        break;
      default:
        return null;
    }
    const clean = String(raw ?? "").trim();
    if (clean === "") return null;
    const n = parseFloat(clean);
    return Number.isFinite(n) ? n : null;
  }

  function matchesNumericFilter(r, colKey, cond) {
    if (!cond || !cond.op) return true;
    const num = getNumericMetric(r, colKey);
    const v1 = cond.val1;
    const v2 = cond.val2;

    switch (cond.op) {
      case "empty":
        return num === null || num === 0;
      case "nonempty":
        return num !== null && num > 0;
      case "gt":
        return num !== null && Number.isFinite(v1) && num > v1;
      case "gte":
        return num !== null && Number.isFinite(v1) && num >= v1;
      case "lt":
        return num !== null && Number.isFinite(v1) && num < v1;
      case "lte":
        return num !== null && Number.isFinite(v1) && num <= v1;
      case "eq":
        return num !== null && Number.isFinite(v1) && num === v1;
      case "neq":
        return num !== null && Number.isFinite(v1) && num !== v1;
      case "between":
        return num !== null && Number.isFinite(v1) && Number.isFinite(v2) && num >= Math.min(v1, v2) && num <= Math.max(v1, v2);
      default:
        return true;
    }
  }

  function getColFilterValue(r, colKey) {
    switch (colKey) {
      case "rowNumber":
        return String(r.rowNumber);
      case "name":
        return r.name || "(Trống)";
      case "dateLabel":
        return `Ngày ${r.day || "?"} (${r.weekday || "?"})`;
      case "timeRange":
        return `${r.inTime || "—"} → ${r.outTime || "—"}`;
      case "hoursAct":
        return `${r.totalHours || "0:00"} (${r.actCount || "0"} act)`;
      case "aiLate": {
        const clean = String(r.aiLate || "").trim();
        return clean === "" ? "(Trống)" : clean;
      }
      case "aiEarly": {
        const clean = String(r.aiEarly || "").trim();
        return clean === "" ? "(Trống)" : clean;
      }
      case "penalty": {
        const clean = String(r.penalty || "").trim();
        return clean === "" ? "(Trống)" : clean;
      }
      case "cong":
        return r.cong || "(Trống)";
      case "noteStatus":
        return r.note ? r.note.replace(/\s+/g, " ").trim() : "(Trống)";
      case "checkStatus":
        return r.check ? r.check.replace(/\s+/g, " ").trim() : "(Trống)";
      default:
        return "";
    }
  }

  function getColSortValue(r, colKey) {
    switch (colKey) {
      case "rowNumber":
        return r.rowNumber;
      case "dateLabel": {
        const d = parseInt(r.day, 10) || 0;
        return d >= 26 ? d : d + 31; // Sort cycle order: 26..30 then 1..25
      }
      case "aiLate":
        return r.aiLate === "" ? -1 : parseFloat(r.aiLate) || 0;
      case "aiEarly":
        return r.aiEarly === "" ? -1 : parseFloat(r.aiEarly) || 0;
      case "penalty":
        return r.penalty === "" ? -1 : parseFloat(r.penalty) || 0;
      case "hoursAct": {
        const mins = parseTimeToMinutes(r.totalHours);
        return mins === null ? -1 : mins;
      }
      case "timeRange": {
        const mins = parseTimeToMinutes(r.inTime);
        return mins === null ? -1 : mins;
      }
      default:
        return getColFilterValue(r, colKey).toLowerCase();
    }
  }

  function matchesColumnFilters(r, excludeCol = null) {
    for (const [colKey, allowedSet] of Object.entries(state.columnFilters)) {
      if (colKey === excludeCol) continue;
      if (allowedSet && !allowedSet.has(getColFilterValue(r, colKey))) {
        return false;
      }
    }
    for (const [colKey, cond] of Object.entries(state.numericFilters)) {
      if (colKey === excludeCol) continue;
      if (cond && !matchesNumericFilter(r, colKey, cond)) {
        return false;
      }
    }
    return true;
  }

  function applyFilters() {
    const baseRows = getBaseFilteredRows();

    // Update quick chip counters from baseRows
    const modes = ["all", "off_leave", "has_off", "only_off", "only_leave", "only_half", "only_work", "late_early", "has_note", "check_warn"];
    for (const m of modes) {
      const span = document.querySelector(`[data-count="${m}"]`);
      if (span) {
        span.textContent = m === "all" ? baseRows.length : baseRows.filter((r) => matchesMode(r, m)).length;
      }
    }

    let result = baseRows.filter((r) => matchesMode(r, state.quickMode) && matchesColumnFilters(r));

    if (state.sortState) {
      const { colKey, dir } = state.sortState;
      const mult = dir === "asc" ? 1 : -1;
      result = [...result].sort((a, b) => {
        const va = getColSortValue(a, colKey);
        const vb = getColSortValue(b, colKey);
        if (typeof va === "number" && typeof vb === "number") {
          return (va - vb) * mult;
        }
        return String(va).localeCompare(String(vb), "vi") * mult;
      });
    }

    state.filteredRows = result;

    updateHeaderFilterIndicators();
    renderSummary(baseRows, state.filteredRows);
    renderTimeline(baseRows);
    renderTable();
    renderBottomSummary();
    updateBulkBar();
  }

  function updateHeaderFilterIndicators() {
    document.querySelectorAll(".th-filter-btn").forEach((btn) => {
      const colKey = btn.dataset.colFilter;
      const hasFilter = Boolean(state.columnFilters[colKey]) || Boolean(state.numericFilters[colKey]);
      const isSorted = state.sortState?.colKey === colKey;
      btn.classList.toggle("active", hasFilter);
      btn.classList.toggle("sorted", isSorted && !hasFilter);
      btn.closest("th")?.classList.toggle("th-filtered", hasFilter || isSorted);
      btn.textContent = isSorted ? (state.sortState.dir === "asc" ? "▲" : "▼") : "▾";
    });
  }

  const COL_TITLES = {
    rowNumber: "Hàng",
    name: "Nhân sự",
    dateLabel: "Ngày / Thứ",
    timeRange: "Vào - Ra",
    hoursAct: "Giờ / Act",
    aiLate: "AI check đi muộn",
    aiEarly: "AI check về sớm",
    penalty: "Phạt Thời gian đi muộn về sớm",
    cong: "Chấm công",
    noteStatus: "Ghi chú",
    checkStatus: "Check / Giải trình",
  };

  function syncNumFilterInputsVisibility() {
    const op = $("cfmNumOp").value;
    const hideVal1 = !op || op === "empty" || op === "nonempty";
    $("cfmNumVal").classList.toggle("hidden", hideVal1);
    $("cfmNumVal2").classList.toggle("hidden", op !== "between");
  }

  function openColFilterMenu(colKey, anchorBtn) {
    const menu = $("colFilterMenu");
    if (!menu.classList.contains("hidden") && state.activeFilterCol === colKey) {
      menu.classList.add("hidden");
      state.activeFilterCol = null;
      return;
    }

    state.activeFilterCol = colKey;
    $("cfmTitle").textContent = `Lọc: ${COL_TITLES[colKey] || colKey}`;
    $("cfmSearch").value = "";

    // Candidate rows = base + quickMode + other column filters (except this column)
    const candidateRows = getBaseFilteredRows().filter(
      (r) => matchesMode(r, state.quickMode) && matchesColumnFilters(r, colKey)
    );

    const counts = new Map();
    for (const r of candidateRows) {
      const val = getColFilterValue(r, colKey);
      counts.set(val, (counts.get(val) || 0) + 1);
    }

    // Sort unique values nicely
    const uniqueVals = Array.from(counts.keys()).sort((a, b) => {
      if (a === "(Trống)") return 1;
      if (b === "(Trống)") return -1;
      if (colKey === "rowNumber" || AI_PENALTY_COLS.has(colKey)) {
        return (parseFloat(a) || 0) - (parseFloat(b) || 0);
      }
      if (TIME_FILTER_COLS.has(colKey)) {
        const ma = parseTimeToMinutes(a.split(" ")[0]);
        const mb = parseTimeToMinutes(b.split(" ")[0]);
        if (ma !== null && mb !== null) return ma - mb;
      }
      return a.localeCompare(b, "vi");
    });

    state._cfmUniqueVals = uniqueVals;
    state._cfmCounts = counts;

    // Show 1-click OFF / Leave preset bar only on the "Chấm công" column
    $("cfmPresets").classList.toggle("hidden", colKey !== "cong");

    // Show numeric / time comparison filter (>=, >, <, <=, ...)
    const isNumCol = NUMERIC_FILTER_COLS.has(colKey);
    $("cfmNumWrap").classList.toggle("hidden", !isNumCol);

    if (colKey === "hoursAct") {
      $("cfmNumTitle").textContent = "Lọc Tổng giờ làm (VD: 9:10 hoặc 9h30):";
      $("cfmNumVal").placeholder = "VD: 9:10";
      $("cfmNumVal2").placeholder = "Đến (VD: 10:00)";
    } else if (colKey === "timeRange") {
      $("cfmNumTitle").textContent = "Lọc Giờ vào (VD: 9:30):";
      $("cfmNumVal").placeholder = "VD: 9:30";
      $("cfmNumVal2").placeholder = "Đến (VD: 10:00)";
    } else if (AI_PENALTY_COLS.has(colKey)) {
      $("cfmNumTitle").textContent = "Lọc theo số phút:";
      $("cfmNumVal").placeholder = "VD: 10";
      $("cfmNumVal2").placeholder = "Đến...";
    } else {
      $("cfmNumTitle").textContent = "Lọc theo điều kiện số:";
      $("cfmNumVal").placeholder = "Số...";
      $("cfmNumVal2").placeholder = "Đến...";
    }

    const quickPresetsByCol = AI_PENALTY_COLS.has(colKey)
      ? [
          { op: "gt", raw: "0", label: "> 0" },
          { op: "gte", raw: "10", label: ">= 10p", cls: "cfm-preset-off" },
          { op: "lt", raw: "10", label: "< 10p" },
          { op: "gte", raw: "30", label: ">= 30p" },
          { op: "gte", raw: "60", label: ">= 60p" },
          { op: "empty", raw: "", label: "= 0 / Trống", cls: "btn-ghost" },
        ]
      : colKey === "hoursAct"
      ? [
          { op: "gte", raw: "9:10", label: ">= 9:10", cls: "cfm-preset-off" },
          { op: "gte", raw: "9:00", label: ">= 9:00" },
          { op: "gte", raw: "8:30", label: ">= 8:30" },
          { op: "lt", raw: "8:00", label: "< 8:00" },
          { op: "empty", raw: "", label: "= 0:00", cls: "btn-ghost" },
        ]
      : colKey === "timeRange"
      ? [
          { op: "gt", raw: "9:30", label: "Vào > 9:30", cls: "cfm-preset-off" },
          { op: "gte", raw: "9:00", label: "Vào >= 9:00" },
          { op: "gt", raw: "8:30", label: "Vào > 8:30" },
          { op: "empty", raw: "", label: "= 0:00", cls: "btn-ghost" },
        ]
      : [];

    const quickWrap = $("cfmNumQuick");
    if (quickPresetsByCol.length > 0) {
      quickWrap.innerHTML = quickPresetsByCol
        .map(
          (p) =>
            `<button type="button" class="btn btn-xs ${p.cls || "btn-secondary"}" data-num-preset="${p.op}:${escapeHtml(p.raw)}">${escapeHtml(p.label)}</button>`
        )
        .join("");
      quickWrap.classList.remove("hidden");
    } else {
      quickWrap.innerHTML = "";
      quickWrap.classList.add("hidden");
    }

    const existingNum = state.numericFilters[colKey];
    $("cfmNumOp").value = existingNum?.op || "";
    $("cfmNumVal").value = existingNum?.raw1 ?? (existingNum && Number.isFinite(existingNum.val1) ? String(existingNum.val1) : "");
    $("cfmNumVal2").value = existingNum?.raw2 ?? (existingNum && Number.isFinite(existingNum.val2) ? String(existingNum.val2) : "");
    syncNumFilterInputsVisibility();

    const existing = state.columnFilters[colKey];
    state.activeFilterDraft = existing ? new Set(existing) : new Set(uniqueVals);

    renderColFilterList();

    menu.classList.remove("hidden");
    const rect = anchorBtn.getBoundingClientRect();
    const menuW = 312;
    const left = Math.min(Math.max(8, rect.left - menuW + rect.width + 20), window.innerWidth - menuW - 8);
    const top = Math.min(rect.bottom + 4, window.innerHeight - 480);
    menu.style.left = `${left}px`;
    menu.style.top = `${Math.max(8, top)}px`;
    if (isNumCol && (AI_PENALTY_COLS.has(colKey) || TIME_FILTER_COLS.has(colKey))) {
      $("cfmNumOp").focus();
    } else {
      $("cfmSearch").focus();
    }
  }

  function renderColFilterList() {
    const q = $("cfmSearch").value.trim().toLowerCase();
    const vals = (state._cfmUniqueVals || []).filter((v) => !q || v.toLowerCase().includes(q));
    const counts = state._cfmCounts || new Map();

    if (vals.length === 0) {
      $("cfmList").innerHTML = `<div class="muted-text" style="padding:10px;text-align:center;">Không tìm thấy giá trị phù hợp</div>`;
      return;
    }

    $("cfmList").innerHTML = vals
      .map((val) => {
        const checked = state.activeFilterDraft.has(val) ? "checked" : "";
        return `
          <label class="cfm-item">
            <span class="cfm-item-left">
              <input type="checkbox" class="cfm-chk" data-val="${escapeHtml(val)}" ${checked} />
              <span class="cfm-item-label" title="${escapeHtml(val)}">${escapeHtml(val)}</span>
            </span>
            <span class="cfm-item-count">(${counts.get(val) || 0})</span>
          </label>
        `;
      })
      .join("");
  }

  // ==========================
  // Summary & Timeline
  // ==========================
  function computeStats(rows) {
    let work = 0;
    let leave = 0;
    let off = 0;
    let penaltyMin = 0;
    let lateCnt = 0;
    let earlyCnt = 0;

    for (const r of rows) {
      if (r.day === "31" && !r.cong) continue;
      const c = r.cong.toUpperCase();
      if (c === "X" || c === "WFH") work += 1;
      else if (c === "X/2") { work += 0.5; off += 0.5; }
      else if (c === "XP") { work += 0.5; leave += 0.5; }
      else if (c === "XU") { work += 0.5; }
      else if (c === "P" || c === "L" || c === "CĐ") leave += 1;
      else if (c === "P/2") { leave += 0.5; off += 0.5; }
      else if (c === "U/2") { off += 0.5; }
      else if (c === "PU") { leave += 0.5; }
      else if (c === "OFF") off += 1;

      const pen = parseFloat(r.penalty) || 0;
      const late = parseFloat(r.aiLate) || 0;
      const early = parseFloat(r.aiEarly) || 0;
      if (pen > 0) penaltyMin += pen;
      if (late > 0) lateCnt += 1;
      if (early > 0) earlyCnt += 1;
    }
    return { work, leave, off, penaltyMin, lateCnt, earlyCnt };
  }

  function renderSummary(baseRows, shownRows) {
    const st = computeStats(shownRows);
    const baseSt = computeStats(baseRows);
    const emp = $("filterEmployee").value;

    $("statRows").textContent = shownRows.length;
    $("statRowsSub").textContent = `trên ${baseRows.length} dòng (${state.rows.length} tổng)`;

    // When filtering a specific leave chip, show total of baseRows in subtext for clarity
    $("statWork").textContent = st.work.toFixed(1).replace(/\.0$/, "");
    $("statWorkSub").textContent = emp ? `Tổng cả tháng: ${baseSt.work} công` : "theo bộ lọc đang xem";

    $("statLeave").textContent = st.leave.toFixed(1).replace(/\.0$/, "");
    $("statLeaveSub").textContent = emp ? `Tổng phép/lễ tháng: ${baseSt.leave}` : "P, XP, L, CĐ";

    $("statOff").textContent = st.off.toFixed(1).replace(/\.0$/, "");
    $("statOffSub").textContent = emp ? `Tổng OFF tháng: ${baseSt.off}` : "OFF + 0.5 X/2";

    $("statPenalty").textContent = `${st.penaltyMin}p`;
    $("statPenaltySub").textContent = `${st.lateCnt} lần muộn • ${st.earlyCnt} lần sớm`;
  }

  function renderTimeline(baseRows) {
    const emp = $("filterEmployee").value;
    const card = $("timelineCard");
    if (!emp || baseRows.length === 0) {
      card.classList.add("hidden");
      return;
    }
    card.classList.remove("hidden");
    $("timelineTitle").textContent = `Lịch chấm công: ${emp}`;

    const grid = $("timelineGrid");
    grid.innerHTML = baseRows
      .filter((r) => !(r.day === "31" && !r.cong))
      .map((r) => {
        const c = r.cong.toUpperCase();
        let cls = "t-off";
        if (c === "X" || c === "WFH") cls = "t-x";
        else if (["X/2", "XP", "XU"].includes(c)) cls = "t-half";
        else if (["P", "P/2", "L", "CĐ"].includes(c)) cls = "t-p";

        const pen = parseFloat(r.penalty) || 0;
        return `
          <div class="day-pill ${cls}" data-edit-row="${r.rowNumber}" title="${escapeHtml(r.weekday)} ${escapeHtml(r.day)}: ${escapeHtml(r.inTime)} - ${escapeHtml(r.outTime)}&#10;${escapeHtml(r.note)}">
            <div class="dp-day">${escapeHtml(r.weekday)} ${escapeHtml(r.day)}</div>
            <div class="dp-code">${escapeHtml(r.cong || "—")}</div>
            <div class="dp-pen">${pen > 0 ? `-${pen}p` : ""}</div>
          </div>
        `;
      })
      .join("");
  }

  // ==========================
  // Table Rendering
  // ==========================
  function getCongBadgeClass(cong) {
    const c = (cong || "").toUpperCase();
    if (c === "X" || c === "WFH") return "b-x";
    if (["X/2", "XP", "XU"].includes(c)) return "b-half";
    if (["P", "P/2", "PU"].includes(c)) return "b-p";
    if (["L", "L/2", "CĐ", "CĐ/2"].includes(c)) return "b-l";
    if (c === "OFF" || c === "U" || c === "U/2") return "b-off";
    return "b-empty";
  }

  function renderMinuteCell(rawVal, clsName) {
    const clean = String(rawVal ?? "").trim();
    if (!clean) return `<span class="muted-text">—</span>`;
    const num = parseFloat(clean);
    if (!Number.isFinite(num) || num <= 0) {
      return `<span class="muted-text">${escapeHtml(clean)}</span>`;
    }
    return `<span class="ai-line ${clsName}">${escapeHtml(clean)}p</span>`;
  }

  function renderEditableMinuteCell(r, fieldKey, clsName, label) {
    const clean = String(r[fieldKey] ?? "").trim();
    const inner = renderMinuteCell(clean, clsName);
    const clearBtn =
      clean !== ""
        ? `<button type="button" class="inline-min-clear" data-clear-min="${fieldKey}" data-row="${r.rowNumber}" title="Xóa ô ${label} này">✕</button>`
        : "";
    return `<div class="inline-min-wrap"><button type="button" class="inline-min-btn" data-inline-min="${fieldKey}" data-row="${r.rowNumber}" title="Bấm để sửa hoặc xóa ${label}">${inner}</button>${clearBtn}</div>`;
  }

  function renderTable() {
    const tbody = $("tableBody");
    if (state.filteredRows.length === 0) {
      tbody.innerHTML = `<tr><td colspan="13" class="empty-state">Không có dòng nào phù hợp với bộ lọc hiện tại.</td></tr>`;
      $("chkAll").checked = false;
      return;
    }

    const html = state.filteredRows
      .map((r) => {
        const isSel = state.selectedRows.has(r.rowNumber);
        const isOff = ["OFF", "P", "U", "L"].includes(r.cong.toUpperCase());
        const badgeCls = getCongBadgeClass(r.cong);

        const lateHtml = renderEditableMinuteCell(r, "aiLate", "ai-late", "AI check đi muộn");
        const earlyHtml = renderEditableMinuteCell(r, "aiEarly", "ai-early", "AI check về sớm");
        const penaltyHtml = renderMinuteCell(r.penalty, "ai-total");

        const checkParts = [];
        if (r.check) checkParts.push(`<div>${escapeHtml(r.check)}</div>`);
        if (r.explain) checkParts.push(`<div class="emp-sub"><strong>GT:</strong> ${escapeHtml(r.explain)}</div>`);
        if (r.explainRes) checkParts.push(`<div class="emp-sub"><strong>KQ:</strong> ${escapeHtml(r.explainRes)}</div>`);

        const congOpts = CONG_OPTIONS.map(
          (opt) => `<option value="${escapeHtml(opt)}" ${r.cong === opt ? "selected" : ""}>${opt || "(Trống)"}</option>`
        ).join("");

        return `
          <tr class="${isSel ? "row-selected" : ""} ${isOff ? "row-is-off" : ""}" data-row="${r.rowNumber}">
            <td class="col-chk"><input type="checkbox" class="row-chk" data-row="${r.rowNumber}" ${isSel ? "checked" : ""} /></td>
            <td class="col-row">${r.rowNumber}</td>
            <td class="col-emp">
              <div class="emp-name">${escapeHtml(r.name)}</div>
              <div class="emp-sub">${escapeHtml(r.mnv)}${r.area ? ` • ${escapeHtml(r.area)}` : ""}</div>
            </td>
            <td class="col-date">
              <strong>Ngày ${escapeHtml(r.day)}</strong>
              <div class="emp-sub">${escapeHtml(r.weekday)}</div>
            </td>
            <td class="col-time">
              <div>${escapeHtml(r.inTime || "—")} → ${escapeHtml(r.outTime || "—")}</div>
            </td>
            <td class="col-act">
              <div>${escapeHtml(r.totalHours || "—")}</div>
              <div class="emp-sub">${escapeHtml(r.actCount || "0")} act</div>
            </td>
            <td class="col-late">${lateHtml}</td>
            <td class="col-early">${earlyHtml}</td>
            <td class="col-penalty">${penaltyHtml}</td>
            <td class="col-cong">
              <select class="inline-cong ${badgeCls}" data-inline-cong="${r.rowNumber}" title="Đổi nhanh trạng thái chấm công">
                ${congOpts}
              </select>
            </td>
            <td class="col-note"><div class="note-text">${escapeHtml(r.note)}</div></td>
            <td class="col-check"><div class="note-text">${checkParts.join("") || '<span class="muted-text">—</span>'}</div></td>
            <td class="col-actions">
              <div class="action-btns">
                <button class="btn-icon" data-edit-row="${r.rowNumber}" title="Sửa chi tiết / xóa nội dung ô">✏️ Sửa</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join("");

    tbody.innerHTML = html;

    const allChecked =
      state.filteredRows.length > 0 && state.filteredRows.every((r) => state.selectedRows.has(r.rowNumber));
    $("chkAll").checked = allChecked;
  }

  function getVisibleBottomSummaryRows(applyTopFilters = true) {
    const bs = state.bottomSummary;
    if (!bs) return [];
    if (!applyTopFilters) return bs.rows;

    const emp = $("filterEmployee").value;
    const area = $("filterArea").value;
    return bs.rows.filter((r) => {
      if (emp && r.name !== emp) return false;
      if (area && r.area !== area) return false;
      return true;
    });
  }

  function getNumericMode(rows, colIdx) {
    if (colIdx < 0 || !rows || rows.length === 0) return null;
    const freq = new Map();
    for (const r of rows) {
      const n = parseFloat(r.cells[colIdx]);
      if (!Number.isFinite(n)) continue;
      const key = n.toFixed(2);
      freq.set(key, (freq.get(key) || 0) + 1);
    }
    let bestKey = null;
    let bestCnt = 0;
    for (const [k, cnt] of freq.entries()) {
      if (cnt > bestCnt) {
        bestCnt = cnt;
        bestKey = k;
      }
    }
    return bestKey !== null ? parseFloat(bestKey) : null;
  }

  function renderSummaryTableMarkup({ headEl, bodyEl, footEl, bs, rows, selectedEmp }) {
    const headCols = bs.columns
      .map((col, idx) => {
        const cls = idx === 0 ? "bs-text" : idx === 1 ? "bs-code" : "";
        return `<th class="${cls}">${escapeHtml(col.header)}</th>`;
      })
      .join("");
    headEl.innerHTML = `<tr><th class="bs-stt">STT</th>${headCols}</tr>`;

    const findCol = (needle) => bs.columns.findIndex((c) => c.header.toUpperCase().includes(needle));
    const tPhepColIdx = findCol("T PHÉP");
    const tOffColIdx = findCol("T OFF");
    const congPhepColIdx = findCol("CÔNG PHÉP");
    const thieuThuaColIdx = findCol("THIẾU THỪA");
    const offRemainColIdx = findCol("OFF CÒN LẠI");

    const quotaOff = parseFloat(bs.quotaOff) || 6;
    const stdCongPhep = getNumericMode(bs.rows, congPhepColIdx);
    const stdThieuThua = getNumericMode(bs.rows, thieuThuaColIdx);

    if (rows.length === 0) {
      bodyEl.innerHTML = `<tr><td colspan="${bs.columns.length + 1}" class="empty-state">Không có nhân sự nào khớp bộ lọc phía trên.</td></tr>`;
    } else {
      bodyEl.innerHTML = rows
        .map((r) => {
          const isActive = selectedEmp && r.name === selectedEmp;
          let hasAbnormality = false;

          const tds = r.cells
            .map((val, idx) => {
              if (idx === 0) return `<td class="bs-text">${escapeHtml(val)}</td>`;
              if (idx === 1) return `<td class="bs-code">${escapeHtml(val)}</td>`;

              const num = parseFloat(val);
              const isNum = val !== "" && Number.isFinite(num);

              if (idx === tPhepColIdx && isNum) {
                if (num >= 3) {
                  hasAbnormality = true;
                  return `<td><span class="sum-pill sum-warn-high" title="Nghỉ phép nhiều (≥ 3 ngày)">${escapeHtml(val)}</span></td>`;
                }
                if (num > 0.01) {
                  return `<td><span class="sum-pill sum-info" title="Có nghỉ phép">${escapeHtml(val)}</span></td>`;
                }
                return `<td><span class="sum-zero">${escapeHtml(val)}</span></td>`;
              }

              if (idx === tOffColIdx && isNum) {
                if (num > quotaOff + 0.01) {
                  hasAbnormality = true;
                  return `<td><span class="sum-pill sum-neg" title="Vượt định mức OFF (${quotaOff})">${escapeHtml(val)}</span></td>`;
                }
                if (num < quotaOff - 0.01) {
                  hasAbnormality = true;
                  return `<td><span class="sum-pill sum-warn" title="OFF ít hơn định mức (${quotaOff})">${escapeHtml(val)}</span></td>`;
                }
                return `<td><span class="sum-zero">${escapeHtml(val)}</span></td>`;
              }

              if (idx === congPhepColIdx && isNum && stdCongPhep !== null) {
                if (num < stdCongPhep - 0.01) {
                  hasAbnormality = true;
                  return `<td><span class="sum-pill sum-neg-soft" title="Thấp hơn mức chuẩn (${stdCongPhep})">${escapeHtml(val)}</span></td>`;
                }
                if (num > stdCongPhep + 0.01) {
                  hasAbnormality = true;
                  return `<td><span class="sum-pill sum-pos" title="Cao hơn mức chuẩn (${stdCongPhep})">${escapeHtml(val)}</span></td>`;
                }
              }

              if (idx === thieuThuaColIdx && isNum && stdThieuThua !== null && Math.abs(num - stdThieuThua) > 0.01) {
                hasAbnormality = true;
                return `<td><span class="sum-pill sum-warn" title="Lệch chuẩn chu kỳ (${stdThieuThua}) — kiểm tra ngày thiếu/không lương">${escapeHtml(val)}</span></td>`;
              }

              if (idx === offRemainColIdx && isNum) {
                if (num < -0.01) {
                  hasAbnormality = true;
                  return `<td><span class="sum-pill sum-neg" title="Âm ngày OFF">${escapeHtml(val)}</span></td>`;
                }
                if (num > 0.01) {
                  hasAbnormality = true;
                  return `<td><span class="sum-pill sum-pos" title="Còn dư ngày OFF">${escapeHtml(val)}</span></td>`;
                }
                return `<td><span class="sum-zero">${escapeHtml(val)}</span></td>`;
              }

              return `<td>${escapeHtml(val)}</td>`;
            })
            .join("");

          const rowCls = [
            isActive ? "summary-row-active" : hasAbnormality ? "summary-row-diff" : "",
          ]
            .filter(Boolean)
            .join(" ");

          return `<tr class="${rowCls}" data-summary-emp="${escapeHtml(r.name)}" title="Bấm để lọc nhân sự này trên bảng chính"><td class="bs-stt">${escapeHtml(r.stt)}</td>${tds}</tr>`;
        })
        .join("");
    }

    if (bs.totalRow) {
      const footTds = bs.totalRow.cells
        .map((val, idx) => {
          if (idx === 0) return `<td class="bs-text">${escapeHtml(val || "TỔNG CỘNG")}</td>`;
          if (idx === 1) return `<td class="bs-code">${escapeHtml(val)}</td>`;
          return `<td>${escapeHtml(val)}</td>`;
        })
        .join("");
      footEl.innerHTML = `<tr><td class="bs-stt">∑</td>${footTds}</tr>`;
    } else {
      footEl.innerHTML = "";
    }
  }

  function renderSummaryModal() {
    const bs = state.bottomSummary;
    if (!bs || bs.rows.length === 0) return;

    $("summaryModalRange").textContent = bs.rangeLabel;
    const quotaEl = $("summaryModalQuota");
    if (bs.quotaOff) {
      quotaEl.textContent = `TỔNG OFF: ${bs.quotaOff}`;
      quotaEl.classList.remove("hidden");
    } else {
      quotaEl.classList.add("hidden");
    }

    const syncChecked = $("chkSyncSummaryModal")?.checked;
    const rows = getVisibleBottomSummaryRows(Boolean(syncChecked));
    renderSummaryTableMarkup({
      headEl: $("summaryModalHead"),
      bodyEl: $("summaryModalBody"),
      footEl: $("summaryModalFoot"),
      bs,
      rows,
      selectedEmp: $("filterEmployee").value,
    });
  }

  function renderBottomSummary() {
    const card = $("bottomSummaryCard");
    const topBtn = $("btnOpenBottomSummary");
    const bs = state.bottomSummary;
    if (!bs || bs.rows.length === 0) {
      card.classList.add("hidden");
      topBtn?.classList.add("hidden");
      return;
    }

    card.classList.remove("hidden");
    if (topBtn) {
      topBtn.classList.remove("hidden");
      topBtn.textContent = `📊 Thống kê (${bs.rows.length})`;
    }
    $("bottomSummaryRange").textContent = bs.rangeLabel;
    const quotaEl = $("bottomSummaryQuota");
    if (bs.quotaOff) {
      quotaEl.textContent = `TỔNG OFF: ${bs.quotaOff}`;
      quotaEl.classList.remove("hidden");
    } else {
      quotaEl.classList.add("hidden");
    }

    const syncChecked = $("chkSyncBottomSummary")?.checked;
    renderSummaryTableMarkup({
      headEl: $("bottomSummaryHead"),
      bodyEl: $("bottomSummaryBody"),
      footEl: $("bottomSummaryFoot"),
      bs,
      rows: getVisibleBottomSummaryRows(Boolean(syncChecked)),
      selectedEmp: $("filterEmployee").value,
    });

    if (!$("summaryModal").classList.contains("hidden")) {
      renderSummaryModal();
    }
  }

  async function copyBottomSummary(applyTopFilters = true) {
    const bs = state.bottomSummary;
    if (!bs || bs.rows.length === 0) {
      showToast("Không có bảng thống kê để copy!", "error");
      return;
    }
    const rows = getVisibleBottomSummaryRows(applyTopFilters);
    const lines = [
      ["STT", ...bs.columns.map((c) => c.header)].join("\t"),
      ...rows.map((r) => [r.stt, ...r.cells].join("\t")),
    ];
    if (bs.totalRow) {
      lines.push(["", ...bs.totalRow.cells].join("\t"));
    }
    const text = lines.join("\n");
    try {
      await navigator.clipboard.writeText(text);
      showToast(`Đã copy bảng thống kê (${bs.rangeLabel}) dạng Excel/TSV!`, "success");
    } catch {
      prompt("Copy bảng thống kê dưới đây:", text);
    }
  }

  function updateBulkBar() {
    const cnt = state.selectedRows.size;
    $("bulkCount").textContent = cnt;
    $("bulkBar").classList.toggle("hidden", cnt === 0);
  }

  // ==========================
  // Google Sheets Write Operations (Add, Edit, Delete)
  // ==========================
  async function updateSingleCell(rowNumber, colIdx, value) {
    if (colIdx < 0) return;
    const colLet = colIndexToLetter(colIdx);
    const range = encodeURIComponent(`'${state.currentSheet.title}'!${colLet}${rowNumber}`);
    await sheetsRequest(`/values/${range}?valueInputOption=USER_ENTERED`, {
      method: "PUT",
      body: JSON.stringify({ values: [[value]] }),
    });
  }

  async function saveInlineMinuteCell(rowNumber, fieldKey, newValue) {
    const colIdx = state.colMap[fieldKey];
    if (colIdx === undefined || colIdx < 0) {
      throw new Error(`Không tìm thấy cột ${fieldKey} trong sheet.`);
    }
    const cleanVal = String(newValue ?? "").trim();
    const rowObj = state.rows.find((x) => x.rowNumber === rowNumber);
    if (!rowObj) return;

    await updateSingleCell(rowNumber, colIdx, cleanVal);
    rowObj[fieldKey] = cleanVal;
    if (Array.isArray(rowObj.rawValues)) rowObj.rawValues[colIdx] = cleanVal;
    if (Array.isArray(rowObj.rawFormulas)) rowObj.rawFormulas[colIdx] = cleanVal;

    // Refresh formula-driven penalty column for this single row
    const penIdx = state.colMap.penalty;
    if (penIdx >= 0 && state.currentSheet) {
      try {
        const penCol = colIndexToLetter(penIdx);
        const penRange = encodeURIComponent(`'${state.currentSheet.title}'!${penCol}${rowNumber}`);
        const penRes = await sheetsRequest(`/values/${penRange}?valueRenderOption=FORMATTED_VALUE`);
        const newPen = String(penRes.values?.[0]?.[0] ?? "").trim();
        rowObj.penalty = newPen;
        if (Array.isArray(rowObj.rawValues)) rowObj.rawValues[penIdx] = newPen;
      } catch (err) {
        console.warn("Refresh single penalty cell failed:", err);
      }
    }

    const colLabel = fieldKey === "aiLate" ? "AI check đi muộn" : "AI check về sớm";
    showToast(
      cleanVal === ""
        ? `Đã xóa ${colLabel} hàng ${rowNumber}`
        : `Đã cập nhật ${colLabel} hàng ${rowNumber} → ${cleanVal}p`,
      "success"
    );
    applyFilters();
  }

  function startInlineMinuteEdit(btn) {
    const rowNum = parseInt(btn.dataset.row, 10);
    const fieldKey = btn.dataset.inlineMin;
    const rowObj = state.rows.find((x) => x.rowNumber === rowNum);
    if (!rowObj) return;

    const wrap = btn.closest(".inline-min-wrap");
    if (!wrap) return;

    const origVal = String(rowObj[fieldKey] ?? "").trim();
    const inp = document.createElement("input");
    inp.type = "text";
    inp.inputMode = "decimal";
    inp.className = "inline-min-input";
    inp.value = origVal;
    inp.placeholder = "trống/số";
    inp.title = "Nhập số phút rồi nhấn Enter để lưu, để trống để xóa, Esc để hủy";

    wrap.innerHTML = "";
    wrap.appendChild(inp);
    inp.focus();
    inp.select();

    let finished = false;
    const commit = async () => {
      if (finished) return;
      finished = true;
      const nextVal = inp.value.trim();
      if (nextVal === origVal) {
        renderTable();
        return;
      }
      inp.disabled = true;
      try {
        await saveInlineMinuteCell(rowNum, fieldKey, nextVal);
      } catch (err) {
        showToast(`Lỗi cập nhật: ${err.message}`, "error");
        renderTable();
      }
    };

    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        commit();
      } else if (e.key === "Escape") {
        finished = true;
        renderTable();
      }
    });
    inp.addEventListener("blur", commit);
  }

  function openEditModal(rowNumber) {
    const r = state.rows.find((x) => x.rowNumber === rowNumber);
    if (!r) return;

    $("editMode").value = "edit";
    $("editRowNumber").value = String(rowNumber);
    $("editModalTitle").textContent = `Chỉnh sửa hàng ${rowNumber} (${r.name} - Ngày ${r.day})`;

    $("fName").value = r.name;
    $("fMnv").value = r.mnv;
    $("fDay").value = r.day;
    $("fWeekday").value = r.weekday;
    $("fCong").value = r.cong;
    $("fIn").value = r.inTime;
    $("fOut").value = r.outTime;
    $("fAct").value = r.actCount;
    $("fNote").value = r.note;
    $("fCheck").value = r.check;
    $("fExplain").value = r.explain;
    $("fExplainRes").value = r.explainRes;

    const cm = state.colMap;
    const checkFx = (colIdx, inputId, tagId) => {
      const rawF = colIdx >= 0 ? String(r.rawFormulas[colIdx] || "") : "";
      const isFx = rawF.startsWith("=");
      $(tagId).classList.toggle("hidden", !isFx);
      const inp = $(inputId);
      inp.value = isFx ? "" : colIdx >= 0 ? String(r.rawValues[colIdx] || "") : "";
      inp.placeholder = isFx ? `Đang dùng công thức (${r.rawValues[colIdx] || "trống"})` : "Nhập số phút...";
      inp.dataset.isFx = isFx ? "1" : "0";
      inp.dataset.origVal = inp.value;
    };

    checkFx(cm.aiLate, "fLate", "fxLate");
    checkFx(cm.aiEarly, "fEarly", "fxEarly");
    checkFx(cm.penalty, "fPenalty", "fxPenalty");

    const anyFx = [$("fLate"), $("fEarly"), $("fPenalty")].some((el) => el.dataset.isFx === "1");
    $("fxWarning").classList.toggle("hidden", !anyFx);

    $("editModal").classList.remove("hidden");
  }

  function openAddModal() {
    $("editMode").value = "add";
    $("editRowNumber").value = "";
    $("editModalTitle").textContent = `Thêm dòng mới vào "${state.currentSheet.title}"`;

    const selectedEmp = $("filterEmployee").value;
    const matched = selectedEmp ? state.rows.find((x) => x.name === selectedEmp) : null;

    $("fName").value = matched ? matched.name : "";
    $("fMnv").value = matched ? matched.mnv : "";
    $("fDay").value = $("filterDay").value || "";
    $("fWeekday").value = "";
    $("fCong").value = "X";
    $("fIn").value = "8:30";
    $("fOut").value = "18:00";
    $("fAct").value = "0";
    $("fLate").value = "";
    $("fEarly").value = "";
    $("fPenalty").value = "";
    $("fLate").dataset.isFx = "0";
    $("fEarly").dataset.isFx = "0";
    $("fPenalty").dataset.isFx = "0";
    $("fxLate").classList.add("hidden");
    $("fxEarly").classList.add("hidden");
    $("fxPenalty").classList.add("hidden");
    $("fxWarning").classList.add("hidden");
    $("fNote").value = "";
    $("fCheck").value = "";
    $("fExplain").value = "";
    $("fExplainRes").value = "";

    $("editModal").classList.remove("hidden");
  }

  async function handleSaveEditForm(e) {
    e.preventDefault();
    const btn = $("btnSaveRow");
    btn.disabled = true;
    btn.textContent = "Đang lưu...";

    try {
      const mode = $("editMode").value;
      const cm = state.colMap;
      const sheetName = state.currentSheet.title;

      const fieldMap = [
        { idx: cm.name, val: $("fName").value.trim() },
        { idx: cm.mnv, val: $("fMnv").value.trim() },
        { idx: cm.weekday, val: $("fWeekday").value },
        { idx: cm.day, val: $("fDay").value.trim() },
        { idx: cm.inTime, val: $("fIn").value.trim() },
        { idx: cm.outTime, val: $("fOut").value.trim() },
        { idx: cm.actCount, val: $("fAct").value.trim() },
        { idx: cm.cong, val: $("fCong").value },
        { idx: cm.note, val: $("fNote").value },
        { idx: cm.check, val: $("fCheck").value.trim() },
        { idx: cm.explain, val: $("fExplain").value.trim() },
        { idx: cm.explainRes, val: $("fExplainRes").value.trim() },
      ];

      // Optional AI / Penalty fields: only write if not fx OR user typed something
      for (const [colIdx, id] of [
        [cm.aiLate, "fLate"],
        [cm.aiEarly, "fEarly"],
        [cm.penalty, "fPenalty"],
      ]) {
        const inp = $(id);
        if (colIdx >= 0 && (inp.dataset.isFx !== "1" || inp.value.trim() !== "")) {
          if (inp.value.trim() !== inp.dataset.origVal || mode === "add") {
            fieldMap.push({ idx: colIdx, val: inp.value.trim() });
          }
        }
      }

      if (mode === "edit") {
        const rowNum = parseInt($("editRowNumber").value, 10);
        const origRow = state.rows.find((x) => x.rowNumber === rowNum);
        const dataUpdates = fieldMap
          .filter((f) => {
            if (f.idx < 0) return false;
            if (!origRow) return true;
            const origVal = String(origRow.rawValues[f.idx] ?? "").trim();
            return f.val !== origVal;
          })
          .map((f) => ({
            range: `'${sheetName}'!${colIndexToLetter(f.idx)}${rowNum}`,
            values: [[f.val]],
          }));

        if (dataUpdates.length === 0) {
          showToast("Không có thay đổi nào để lưu.");
          $("editModal").classList.add("hidden");
          return;
        }

        await sheetsRequest("/values:batchUpdate", {
          method: "POST",
          body: JSON.stringify({
            valueInputOption: "USER_ENTERED",
            data: dataUpdates,
          }),
        });
        showToast(`Đã cập nhật hàng ${rowNum} (${dataUpdates.length} ô)!`, "success");
      } else {
        // Insert new row right after detailEndRow (before summary block!)
        const insertAtIndex = state.detailEndRow; // 0-indexed index = rowNumber after detailEndRow
        const newRowNum = insertAtIndex + 1;

        await sheetsRequest(":batchUpdate", {
          method: "POST",
          body: JSON.stringify({
            requests: [
              {
                insertDimension: {
                  range: {
                    sheetId: state.currentSheet.sheetId,
                    dimension: "ROWS",
                    startIndex: insertAtIndex,
                    endIndex: insertAtIndex + 1,
                  },
                  inheritFromBefore: true,
                },
              },
            ],
          }),
        });

        const dataUpdates = fieldMap
          .filter((f) => f.idx >= 0 && f.val !== "")
          .map((f) => ({
            range: `'${sheetName}'!${colIndexToLetter(f.idx)}${newRowNum}`,
            values: [[f.val]],
          }));

        if (dataUpdates.length > 0) {
          await sheetsRequest("/values:batchUpdate", {
            method: "POST",
            body: JSON.stringify({
              valueInputOption: "USER_ENTERED",
              data: dataUpdates,
            }),
          });
        }
        showToast(`Đã thêm dòng mới tại hàng ${newRowNum}!`, "success");
      }

      $("editModal").classList.add("hidden");
      await loadSheetData(sheetName);
    } catch (err) {
      console.error(err);
      showToast(`Lỗi khi lưu: ${err.message}`, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "💾 Lưu lên Google Sheets";
    }
  }

  async function handleBulkSubmit(e) {
    e.preventDefault();
    const useCong = $("bUseCong").checked;
    const useNote = $("bUseNote").checked;
    const useExplain = $("bUseExplain").checked;

    if (!useCong && !useNote && !useExplain) {
      showToast("Hãy tick ít nhất 1 trường cần cập nhật!", "error");
      return;
    }

    const sheetName = state.currentSheet.title;
    const cm = state.colMap;
    const dataUpdates = [];

    for (const rowNum of state.selectedRows) {
      const r = state.rows.find((x) => x.rowNumber === rowNum);
      if (!r) continue;
      if (useCong && cm.cong >= 0) {
        dataUpdates.push({
          range: `'${sheetName}'!${colIndexToLetter(cm.cong)}${rowNum}`,
          values: [[$("bCong").value]],
        });
      }
      if (useNote && cm.note >= 0) {
        const newText = $("bNote").value;
        const val = $("bAppendNote").checked && r.note ? `${r.note}\n${newText}` : newText;
        dataUpdates.push({
          range: `'${sheetName}'!${colIndexToLetter(cm.note)}${rowNum}`,
          values: [[val]],
        });
      }
      if (useExplain && cm.explain >= 0) {
        dataUpdates.push({
          range: `'${sheetName}'!${colIndexToLetter(cm.explain)}${rowNum}`,
          values: [[$("bExplain").value]],
        });
      }
    }

    try {
      await sheetsRequest("/values:batchUpdate", {
        method: "POST",
        body: JSON.stringify({
          valueInputOption: "USER_ENTERED",
          data: dataUpdates,
        }),
      });
      $("bulkModal").classList.add("hidden");
      showToast(`Đã cập nhật hàng loạt ${state.selectedRows.size} dòng!`, "success");
      await loadSheetData(sheetName);
    } catch (err) {
      showToast(`Lỗi sửa hàng loạt: ${err.message}`, "error");
    }
  }

  // ==========================
  // Copy Leave Summary
  // ==========================
  async function copyOffSummary() {
    const rows = state.filteredRows.filter((r) => !(r.day === "31" && !r.cong));
    if (rows.length === 0) {
      showToast("Không có dữ liệu để copy!", "error");
      return;
    }

    const byEmp = new Map();
    for (const r of rows) {
      if (!byEmp.has(r.name)) byEmp.set(r.name, []);
      byEmp.get(r.name).push(r);
    }

    const lines = [];
    for (const [name, list] of byEmp.entries()) {
      const offDays = list.filter((r) => r.cong.toUpperCase() === "OFF").map((r) => `${r.day}(${r.weekday})`);
      const pDays = list.filter((r) => ["P", "P/2", "XP", "PU"].includes(r.cong.toUpperCase())).map((r) => `${r.day}[${r.cong}]`);
      const halfDays = list.filter((r) => ["X/2", "XU"].includes(r.cong.toUpperCase())).map((r) => `${r.day}[${r.cong}]`);
      const otherDays = list.filter((r) => ["U", "L", "CĐ"].includes(r.cong.toUpperCase())).map((r) => `${r.day}[${r.cong}]`);

      const parts = [];
      if (offDays.length) parts.push(`OFF: ${offDays.join(", ")}`);
      if (pDays.length) parts.push(`Phép: ${pDays.join(", ")}`);
      if (halfDays.length) parts.push(`Nửa ngày: ${halfDays.join(", ")}`);
      if (otherDays.length) parts.push(`Khác: ${otherDays.join(", ")}`);

      lines.push(`• ${name}: ${parts.length ? parts.join(" | ") : "Không có ngày nghỉ trong danh sách lọc"}`);
    }

    const text = `[Tóm tắt ngày nghỉ - ${state.currentSheet?.title || ""}]\n${lines.join("\n")}`;
    try {
      await navigator.clipboard.writeText(text);
      showToast("Đã copy tóm tắt ngày nghỉ vào Clipboard!", "success");
    } catch {
      prompt("Copy nội dung dưới đây:", text);
    }
  }

  // ==========================
  // Event Wiring
  // ==========================
  function wireEvents() {
    $("btnThemeToggle")?.addEventListener("click", () => {
      const curr = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
      applyTheme(curr === "dark" ? "light" : "dark");
    });

    $("sheetSelect").addEventListener("change", (e) => loadSheetData(e.target.value));
    $("btnRefresh").addEventListener("click", () => loadSheetData($("sheetSelect").value));
    $("btnAddRow").addEventListener("click", openAddModal);

    ["filterEmployee", "filterArea", "filterDay"].forEach((id) => {
      $(id).addEventListener("change", applyFilters);
    });
    $("filterSearch").addEventListener("input", applyFilters);

    $("btnClearFilters").addEventListener("click", () => {
      $("filterEmployee").value = "";
      $("filterArea").value = "";
      $("filterDay").value = "";
      $("filterSearch").value = "";
      state.quickMode = "all";
      state.columnFilters = {};
      state.numericFilters = {};
      state.sortState = null;
      $("colFilterMenu").classList.add("hidden");
      document.querySelectorAll("#quickChips .chip").forEach((c) => c.classList.toggle("active", c.dataset.mode === "all"));
      applyFilters();
    });

    // Column header filter popover events
    document.querySelectorAll(".th-filter-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        openColFilterMenu(btn.dataset.colFilter, btn);
      });
    });

    $("cfmClose").addEventListener("click", () => {
      $("colFilterMenu").classList.add("hidden");
      state.activeFilterCol = null;
    });

    $("cfmSearch").addEventListener("input", renderColFilterList);

    $("cfmList").addEventListener("change", (e) => {
      if (!e.target.matches(".cfm-chk")) return;
      const val = e.target.dataset.val;
      if (e.target.checked) state.activeFilterDraft.add(val);
      else state.activeFilterDraft.delete(val);
    });

    $("cfmSelectAll").addEventListener("click", () => {
      const q = $("cfmSearch").value.trim().toLowerCase();
      (state._cfmUniqueVals || []).forEach((v) => {
        if (!q || v.toLowerCase().includes(q)) state.activeFilterDraft.add(v);
      });
      renderColFilterList();
    });

    $("cfmClearAll").addEventListener("click", () => {
      const q = $("cfmSearch").value.trim().toLowerCase();
      if (!q) {
        state.activeFilterDraft.clear();
      } else {
        (state._cfmUniqueVals || []).forEach((v) => {
          if (v.toLowerCase().includes(q)) state.activeFilterDraft.delete(v);
        });
      }
      renderColFilterList();
    });

    $("cfmSortAsc").addEventListener("click", () => {
      if (!state.activeFilterCol) return;
      state.sortState = { colKey: state.activeFilterCol, dir: "asc" };
      $("colFilterMenu").classList.add("hidden");
      applyFilters();
    });

    $("cfmSortDesc").addEventListener("click", () => {
      if (!state.activeFilterCol) return;
      state.sortState = { colKey: state.activeFilterCol, dir: "desc" };
      $("colFilterMenu").classList.add("hidden");
      applyFilters();
    });

    $("cfmResetCol").addEventListener("click", () => {
      if (!state.activeFilterCol) return;
      delete state.columnFilters[state.activeFilterCol];
      delete state.numericFilters[state.activeFilterCol];
      if (state.sortState?.colKey === state.activeFilterCol) state.sortState = null;
      $("colFilterMenu").classList.add("hidden");
      state.activeFilterCol = null;
      applyFilters();
    });

    const applyColFilterFromPopover = () => {
      if (!state.activeFilterCol) return;
      const colKey = state.activeFilterCol;

      if (NUMERIC_FILTER_COLS.has(colKey)) {
        const op = $("cfmNumOp").value;
        const raw1 = $("cfmNumVal").value.trim();
        const raw2 = $("cfmNumVal2").value.trim();
        const v1 = parseFilterInputVal(raw1, colKey);
        const v2 = parseFilterInputVal(raw2, colKey);
        const needsVal1 = op && op !== "empty" && op !== "nonempty";
        if (!op) {
          delete state.numericFilters[colKey];
        } else if (op === "between" && (!Number.isFinite(v1) || !Number.isFinite(v2))) {
          showToast("Hãy nhập đủ 2 mốc giá trị hợp lệ (VD: 8:30 và 9:30)!", "error");
          return;
        } else if (needsVal1 && !Number.isFinite(v1)) {
          showToast(
            TIME_FILTER_COLS.has(colKey)
              ? "Hãy nhập giờ hợp lệ (VD: 9:10 hoặc 9:30)!"
              : "Hãy nhập giá trị số cần so sánh!",
            "error"
          );
          $("cfmNumVal").focus();
          return;
        } else {
          state.numericFilters[colKey] = { op, raw1, raw2, val1: v1, val2: v2 };
        }
      }

      const totalUnique = (state._cfmUniqueVals || []).length;
      if (state.activeFilterDraft.size === totalUnique) {
        delete state.columnFilters[colKey];
      } else {
        state.columnFilters[colKey] = new Set(state.activeFilterDraft);
      }
      $("colFilterMenu").classList.add("hidden");
      state.activeFilterCol = null;
      applyFilters();
    };

    $("cfmApply").addEventListener("click", applyColFilterFromPopover);

    $("cfmNumOp").addEventListener("change", () => {
      syncNumFilterInputsVisibility();
      if ($("cfmNumOp").value && !$("cfmNumVal").classList.contains("hidden")) {
        $("cfmNumVal").focus();
      }
    });

    [$("cfmNumVal"), $("cfmNumVal2")].forEach((inp) => {
      inp.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          applyColFilterFromPopover();
        }
      });
    });

    $("cfmNumQuick").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-num-preset]");
      if (!btn || !state.activeFilterCol) return;
      const idxColon = btn.dataset.numPreset.indexOf(":");
      const op = btn.dataset.numPreset.slice(0, idxColon);
      const valStr = btn.dataset.numPreset.slice(idxColon + 1);
      const colKey = state.activeFilterCol;
      state.numericFilters[colKey] = {
        op,
        raw1: valStr,
        raw2: "",
        val1: valStr !== "" ? parseFilterInputVal(valStr, colKey) : NaN,
        val2: NaN,
      };
      delete state.columnFilters[colKey];
      $("colFilterMenu").classList.add("hidden");
      state.activeFilterCol = null;
      applyFilters();
    });

    $("cfmPickOff").addEventListener("click", () => {
      if (state.activeFilterCol !== "cong") return;
      const picked = new Set(
        (state._cfmUniqueVals || []).filter((v) => OFF_VALUE_CODES.has(String(v).toUpperCase()))
      );
      state.columnFilters.cong = picked;
      $("colFilterMenu").classList.add("hidden");
      state.activeFilterCol = null;
      applyFilters();
    });

    $("cfmPickLeave").addEventListener("click", () => {
      if (state.activeFilterCol !== "cong") return;
      const picked = new Set(
        (state._cfmUniqueVals || []).filter((v) => LEAVE_VALUE_CODES.has(String(v).toUpperCase()))
      );
      state.columnFilters.cong = picked;
      $("colFilterMenu").classList.add("hidden");
      state.activeFilterCol = null;
      applyFilters();
    });

    document.addEventListener("click", (e) => {
      const menu = $("colFilterMenu");
      if (!menu.classList.contains("hidden") && !menu.contains(e.target) && !e.target.closest(".th-filter-btn")) {
        menu.classList.add("hidden");
        state.activeFilterCol = null;
      }
    });

    $("quickChips").addEventListener("click", (e) => {
      const btn = e.target.closest(".chip");
      if (!btn) return;
      state.quickMode = btn.dataset.mode;
      document.querySelectorAll("#quickChips .chip").forEach((c) => c.classList.toggle("active", c === btn));
      applyFilters();
    });

    $("btnCopySummary").addEventListener("click", copyOffSummary);

    $("btnOpenBottomSummary").addEventListener("click", () => {
      if (!state.bottomSummary || state.bottomSummary.rows.length === 0) {
        showToast("Sheet hiện tại chưa có bảng thống kê tổng hợp.", "error");
        return;
      }
      renderSummaryModal();
      $("summaryModal").classList.remove("hidden");
    });

    $("chkSyncSummaryModal").addEventListener("change", renderSummaryModal);
    $("btnCopySummaryModal").addEventListener("click", () =>
      copyBottomSummary(Boolean($("chkSyncSummaryModal").checked))
    );
    $("summaryModalBody").addEventListener("click", (e) => {
      const tr = e.target.closest("tr[data-summary-emp]");
      if (!tr) return;
      const empName = tr.dataset.summaryEmp;
      const sel = $("filterEmployee");
      sel.value = sel.value === empName ? "" : empName;
      $("summaryModal").classList.add("hidden");
      applyFilters();
      showToast(sel.value ? `Đã lọc nhân sự: ${sel.value}` : "Đã bỏ lọc nhân sự", "info");
    });

    $("btnPinBottomSummary").addEventListener("click", () => {
      const card = $("bottomSummaryCard");
      const tableCard = document.querySelector(".table-card");
      if (!card || !tableCard) return;
      const isPinnedTop = card.dataset.pinned === "top";
      if (isPinnedTop) {
        tableCard.insertAdjacentElement("afterend", card);
        card.dataset.pinned = "bottom";
        $("btnPinBottomSummary").textContent = "⬆️ Ghim lên trên";
      } else {
        tableCard.insertAdjacentElement("beforebegin", card);
        card.dataset.pinned = "top";
        $("btnPinBottomSummary").textContent = "⬇️ Đưa xuống dưới";
      }
      card.scrollIntoView({ behavior: "smooth", block: "start" });
    });

    $("chkSyncBottomSummary").addEventListener("change", renderBottomSummary);
    $("btnCopyBottomSummary").addEventListener("click", () =>
      copyBottomSummary(Boolean($("chkSyncBottomSummary").checked))
    );
    $("btnToggleBottomSummary").addEventListener("click", () => {
      const wrap = $("bottomSummaryWrap");
      const hidden = wrap.classList.toggle("hidden");
      $("btnToggleBottomSummary").textContent = hidden ? "Mở rộng" : "Thu gọn";
    });
    $("bottomSummaryBody").addEventListener("click", (e) => {
      const tr = e.target.closest("tr[data-summary-emp]");
      if (!tr) return;
      const empName = tr.dataset.summaryEmp;
      const sel = $("filterEmployee");
      sel.value = sel.value === empName ? "" : empName;
      applyFilters();
    });

    // Table delegations
    $("tableBody").addEventListener("click", async (e) => {
      const clearMinBtn = e.target.closest("[data-clear-min]");
      if (clearMinBtn) {
        const rNum = parseInt(clearMinBtn.dataset.row, 10);
        const fieldKey = clearMinBtn.dataset.clearMin;
        clearMinBtn.disabled = true;
        try {
          await saveInlineMinuteCell(rNum, fieldKey, "");
        } catch (err) {
          showToast(`Lỗi xóa ô: ${err.message}`, "error");
          renderTable();
        }
        return;
      }

      const inlineMinBtn = e.target.closest("[data-inline-min]");
      if (inlineMinBtn) {
        startInlineMinuteEdit(inlineMinBtn);
        return;
      }

      const editBtn = e.target.closest("[data-edit-row]");
      if (editBtn) {
        openEditModal(parseInt(editBtn.dataset.editRow, 10));
      }
    });

    $("tableBody").addEventListener("change", async (e) => {
      if (e.target.matches(".row-chk")) {
        const rNum = parseInt(e.target.dataset.row, 10);
        if (e.target.checked) state.selectedRows.add(rNum);
        else state.selectedRows.delete(rNum);
        e.target.closest("tr")?.classList.toggle("row-selected", e.target.checked);
        updateBulkBar();
        return;
      }

      if (e.target.matches("[data-inline-cong]")) {
        const rNum = parseInt(e.target.dataset.inlineCong, 10);
        const newVal = e.target.value;
        e.target.disabled = true;
        try {
          await updateSingleCell(rNum, state.colMap.cong, newVal);
          const rowObj = state.rows.find((x) => x.rowNumber === rNum);
          if (rowObj) rowObj.cong = newVal;
          showToast(`Đã đổi hàng ${rNum} → "${newVal || "(Trống)"}"`, "success");
          applyFilters();
          refreshBottomSummaryOnly();
        } catch (err) {
          showToast(`Lỗi cập nhật: ${err.message}`, "error");
        } finally {
          e.target.disabled = false;
        }
      }
    });

    $("timelineGrid").addEventListener("click", (e) => {
      const pill = e.target.closest("[data-edit-row]");
      if (pill) openEditModal(parseInt(pill.dataset.editRow, 10));
    });

    $("chkAll").addEventListener("change", (e) => {
      if (e.target.checked) {
        state.filteredRows.forEach((r) => state.selectedRows.add(r.rowNumber));
      } else {
        state.filteredRows.forEach((r) => state.selectedRows.delete(r.rowNumber));
      }
      renderTable();
      updateBulkBar();
    });

    $("btnBulkCancel").addEventListener("click", () => {
      state.selectedRows.clear();
      renderTable();
      updateBulkBar();
    });

    $("btnBulkEdit").addEventListener("click", () => {
      $("bulkModalCount").textContent = state.selectedRows.size;
      $("bulkModal").classList.remove("hidden");
    });

    // Clear-single-cell links inside edit modal
    document.querySelectorAll("[data-clear-input]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const inp = $(btn.dataset.clearInput);
        if (inp) {
          inp.value = "";
          inp.focus();
        }
      });
    });

    // Bulk modal enable toggles
    $("bUseCong").addEventListener("change", (e) => ($("bCong").disabled = !e.target.checked));
    $("bUseNote").addEventListener("change", (e) => ($("bNote").disabled = !e.target.checked));
    $("bUseExplain").addEventListener("change", (e) => ($("bExplain").disabled = !e.target.checked));

    // Autofill Ma NV when typing/picking Name in Add modal
    $("fName").addEventListener("change", (e) => {
      const match = state.rows.find((r) => r.name === e.target.value.trim());
      if (match && !$("fMnv").value) $("fMnv").value = match.mnv;
    });

    $("editForm").addEventListener("submit", handleSaveEditForm);
    $("bulkForm").addEventListener("submit", handleBulkSubmit);

    // Settings Modal
    $("btnSettings").addEventListener("click", () => {
      $("sSpreadsheetId").value = state.spreadsheetId || "";
      $("sApiUrl").value = state.apiUrl || "";
      $("sSaJson").value = state.serviceAccount ? JSON.stringify(state.serviceAccount, null, 2) : "";
      $("settingsModal").classList.remove("hidden");
    });

    $("btnFetchApi").addEventListener("click", async () => {
      const btn = $("btnFetchApi");
      const url = $("sApiUrl").value.trim();
      btn.disabled = true;
      const oldText = btn.textContent;
      btn.textContent = "Đang gọi API...";
      try {
        const sa = await fetchCredentialsFromApi(url, true);
        $("sSaJson").value = JSON.stringify(sa, null, 2);
        showToast("Đã lấy key từ API và lưu vào cache trình duyệt!", "success");
      } catch (err) {
        showToast(`Lỗi gọi API: ${err.message}`, "error");
      } finally {
        btn.disabled = false;
        btn.textContent = oldText;
      }
    });

    $("sJsonFile").addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        $("sSaJson").value = reader.result;
        showToast("Đã đọc file JSON, bấm Lưu & Kết nối lại để áp dụng.");
      };
      reader.readAsText(file);
    });

    $("btnResetConfig").addEventListener("click", () => {
      localStorage.removeItem(STORAGE_KEYS.SPREADSHEET_ID);
      localStorage.removeItem(STORAGE_KEYS.SA_JSON);
      localStorage.removeItem(STORAGE_KEYS.API_URL);
      loadConfig();
      $("sSpreadsheetId").value = state.spreadsheetId || "";
      $("sApiUrl").value = state.apiUrl || "";
      $("sSaJson").value = state.serviceAccount ? JSON.stringify(state.serviceAccount, null, 2) : "";
      showToast("Đã xóa cache trình duyệt; khi kết nối sẽ tự gọi lại API mặc định.");
    });

    $("btnSaveSettings").addEventListener("click", async () => {
      try {
        const newId = $("sSpreadsheetId").value.trim();
        const newApiUrl = $("sApiUrl").value.trim();
        const rawJsonText = $("sSaJson").value.trim();
        if (!newId) throw new Error("Thiếu Google Spreadsheet ID.");

        let newSa = null;
        if (rawJsonText) {
          newSa = normalizeServiceAccount(JSON.parse(rawJsonText));
        } else if (newApiUrl) {
          newSa = await fetchCredentialsFromApi(newApiUrl, true);
          $("sSaJson").value = JSON.stringify(newSa, null, 2);
        }

        if (!newSa || !newSa.client_email || !newSa.private_key) {
          throw new Error("Thiếu client_email / private_key hoặc chưa nhập API URL.");
        }

        localStorage.setItem(STORAGE_KEYS.SPREADSHEET_ID, newId);
        localStorage.setItem(STORAGE_KEYS.SA_JSON, JSON.stringify(newSa));
        if (newApiUrl) localStorage.setItem(STORAGE_KEYS.API_URL, newApiUrl);

        state.spreadsheetId = newId;
        state.apiUrl = newApiUrl;
        state.serviceAccount = newSa;
        state.token = null;
        state.tokenExpiresAt = 0;
        $("settingsModal").classList.add("hidden");
        await initLoadSpreadsheet();
        showToast("Kết nối lại thành công!", "success");
      } catch (err) {
        showToast(`Cấu hình không hợp lệ: ${err.message}`, "error");
      }
    });

    // Close modals
    document.querySelectorAll("[data-close]").forEach((btn) => {
      btn.addEventListener("click", () => $(btn.dataset.close).classList.add("hidden"));
    });
    document.querySelectorAll(".modal-backdrop").forEach((bd) => {
      bd.addEventListener("click", (e) => {
        if (e.target === bd) bd.classList.add("hidden");
      });
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        document.querySelectorAll(".modal-backdrop:not(.hidden)").forEach((bd) => bd.classList.add("hidden"));
      }
    });
  }

  // ==========================
  // Boot
  // ==========================
  initTheme();
  loadConfig();
  wireEvents();
  initLoadSpreadsheet();
})();
