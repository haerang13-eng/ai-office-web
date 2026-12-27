/*
 * 3자 AI 비서실 - GitHub Pages 정적 대시보드
 * - Google Identity Services(ID 토큰) 로그인 -> 릴레이 /api/auth/google -> HMAC 세션
 * - 세션은 localStorage 에 보관(최대 30일). 401 이면 즉시 로그아웃.
 * - 비밀 키 없음. config.js 의 GOOGLE_CLIENT_ID / RELAY_URL 만 사용.
 */
(function () {
  "use strict";

  const CONFIG = window.AI_OFFICE_CONFIG || {};
  const CLIENT_ID = String(CONFIG.GOOGLE_CLIENT_ID || "").trim();
  const RELAY_URL = String(CONFIG.RELAY_URL || "").trim().replace(/\/+$/, "");

  function isPlaceholder(value) {
    return !value || /YOUR_|YOUR-|PLACEHOLDER/i.test(value);
  }

  const CONFIG_READY = !isPlaceholder(CLIENT_ID) && !isPlaceholder(RELAY_URL);

  const SESSION_KEY = "ai-office-session-v1";
  // 피드 대화 캐시는 30일 세션 키와 별도로 둔다. 로그아웃·401 만료 시 삭제된다.
  const FEED_CACHE_KEY = "ai-office-feed-cache-v1";
  const FEED_CACHE_LIMIT = 100;
  const PROMPT_DEFAULT_MAX = 1000;
  const POLL_MS = { office: 25000, room: 28000 };

  const AGENT_META = {
    user: { label: "나", initial: "나" },
    pickle: { label: "피클 AI", initial: "피" },
    muse: { label: "메타 뮤즈", initial: "뮤" },
    gemini: { label: "제미나이", initial: "제" },
    system: { label: "시스템", initial: "!" }
  };

  const state = {
    session: null,
    loggedIn: false,
    activeTab: "office",
    feed: null,
    hasLoaded: false,
    pollTimer: null,
    refreshInFlight: null,
    ackedIds: new Set(),
    ackInFlight: new Set(),
    expandedRelays: new Set(),
    excludeGemini: false,
    roomMode: "one_shot",
    turns: 4,
    localStatus: null,
    sendingOffice: false,
    sendingRoom: false,
    promptRules: "",
    promptUpdatedAt: null,
    promptMaxLength: PROMPT_DEFAULT_MAX,
    promptSavedIsDefault: true,
    promptLoaded: false,
    promptLoading: false,
    promptSaving: false,
    promptStatus: null,
    googleInitialized: false,
    googleInitAttempts: 0
  };

  const el = {
    loginScreen: document.getElementById("login-screen"),
    loginMessage: document.getElementById("login-message"),
    googleSignin: document.getElementById("google-signin"),
    configWarning: document.getElementById("config-warning"),
    officeApp: document.getElementById("office-app"),
    userEmail: document.getElementById("user-email"),
    logoutBtn: document.getElementById("logout-btn"),
    tabButtons: Array.from(document.querySelectorAll(".tab-btn")),
    panels: {
      office: document.getElementById("panel-office"),
      room: document.getElementById("panel-room"),
      prompt: document.getElementById("panel-prompt")
    },
    officeForm: document.getElementById("office-form"),
    officeTarget: document.getElementById("office-target"),
    officeInput: document.getElementById("office-input"),
    officeSend: document.getElementById("office-send"),
    officeMessages: document.getElementById("office-messages"),
    officeStatus: document.getElementById("office-status"),
    officeExcludeGemini: document.getElementById("office-exclude-gemini"),
    roomForm: document.getElementById("room-form"),
    roomInput: document.getElementById("room-input"),
    roomSend: document.getElementById("room-send"),
    roomMessages: document.getElementById("room-messages"),
    roomStatus: document.getElementById("room-status"),
    roomExcludeGemini: document.getElementById("room-exclude-gemini"),
    modeButtons: Array.from(document.querySelectorAll(".seg-btn[data-mode]")),
    turnButtons: Array.from(document.querySelectorAll(".turn-pill[data-turns]")),
    turnPills: document.getElementById("turn-pills"),
    roomModeHint: document.getElementById("room-mode-hint"),
    roomComposerHint: document.getElementById("room-composer-hint"),
    promptForm: document.getElementById("prompt-form"),
    promptInput: document.getElementById("prompt-input"),
    promptCount: document.getElementById("prompt-count"),
    promptMeta: document.getElementById("prompt-meta"),
    promptSave: document.getElementById("prompt-save"),
    promptReset: document.getElementById("prompt-reset"),
    promptStatus: document.getElementById("prompt-status"),
    srLive: document.getElementById("sr-live")
  };

  class UnauthorizedError extends Error {
    constructor(message) {
      super(message || "세션이 만료되었습니다.");
      this.name = "UnauthorizedError";
    }
  }

  class ApiError extends Error {
    constructor(message, status, data) {
      super(message || "요청에 실패했습니다.");
      this.name = "ApiError";
      this.status = status || 0;
      this.data = data || null;
    }
  }

  // -----------------------------------------------------------------------
  // 세션 (localStorage 보관 — 로그아웃/만료 시 삭제)
  // -----------------------------------------------------------------------

  function readStoredSession() {
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      if (!raw) return { session: null, expired: false };
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.token !== "string" || typeof parsed.email !== "string") {
        localStorage.removeItem(SESSION_KEY);
        return { session: null, expired: false };
      }
      if (parsed.expiresAt && Number(parsed.expiresAt) <= Date.now()) {
        localStorage.removeItem(SESSION_KEY);
        return { session: null, expired: true };
      }
      return { session: parsed, expired: false };
    } catch (err) {
      try { localStorage.removeItem(SESSION_KEY); } catch (ignored) {}
      return { session: null, expired: false };
    }
  }

  function writeStoredSession(session) {
    try {
      localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } catch (err) {
      // 저장 공간이 막혀도 현재 탭 메모리 세션으로는 계속 동작한다.
    }
  }

  function clearStoredSession() {
    try { localStorage.removeItem(SESSION_KEY); } catch (err) {}
  }

  // -----------------------------------------------------------------------
  // 피드 대화 캐시 (localStorage · id 기준 병합 · 최대 100건)
  // 서버 /tmp 가 재배포로 비워져도 보던 대화가 화면에 남도록 한다.
  // -----------------------------------------------------------------------

  function mergeFeedMessages(cached, server) {
    const byId = new Map();
    (Array.isArray(cached) ? cached : []).forEach(function (message) {
      if (message && message.id) byId.set(message.id, message);
    });
    // 같은 id 는 서버 피드 값이 우선한다(읽음 처리 등 최신 상태 반영).
    (Array.isArray(server) ? server : []).forEach(function (message) {
      if (message && message.id) byId.set(message.id, message);
    });
    const merged = Array.from(byId.values());
    merged.sort(function (a, b) {
      const left = String(a.created_at || "");
      const right = String(b.created_at || "");
      if (left < right) return -1;
      if (left > right) return 1;
      return 0;
    });
    return merged.slice(-FEED_CACHE_LIMIT);
  }

  function readStoredFeedCache(email) {
    try {
      const raw = localStorage.getItem(FEED_CACHE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.messages)) {
        localStorage.removeItem(FEED_CACHE_KEY);
        return [];
      }
      if (email && parsed.email && parsed.email !== email) {
        localStorage.removeItem(FEED_CACHE_KEY);
        return [];
      }
      return mergeFeedMessages(parsed.messages, []);
    } catch (err) {
      try { localStorage.removeItem(FEED_CACHE_KEY); } catch (ignored) {}
      return [];
    }
  }

  function writeStoredFeedCache(messages, email) {
    try {
      const trimmed = mergeFeedMessages([], messages);
      if (!trimmed.length) {
        localStorage.removeItem(FEED_CACHE_KEY);
        return;
      }
      localStorage.setItem(
        FEED_CACHE_KEY,
        JSON.stringify({ email: email || "", messages: trimmed, updatedAt: Date.now() })
      );
    } catch (err) {
      // 저장 공간이 막혀도 현재 화면 표시에는 영향이 없다.
    }
  }

  function clearStoredFeedCache() {
    try { localStorage.removeItem(FEED_CACHE_KEY); } catch (err) {}
  }

  function currentEmail() {
    return state.session && state.session.email ? state.session.email : "";
  }

  // -----------------------------------------------------------------------
  // 공통 유틸 & API
  // -----------------------------------------------------------------------

  function setLoginMessage(text, ok) {
    if (!el.loginMessage) return;
    el.loginMessage.textContent = text || "";
    el.loginMessage.classList.toggle("ok", Boolean(ok));
  }

  function announce(text) {
    if (!el.srLive) return;
    el.srLive.textContent = "";
    window.setTimeout(function () {
      el.srLive.textContent = text;
    }, 30);
  }

  function parseJsonSafe(response) {
    return response.json().catch(function () { return null; });
  }

  function extractErrorMessage(data, response) {
    if (data && typeof data.detail === "string" && data.detail.trim()) {
      return data.detail.trim();
    }
    if (data && Array.isArray(data.detail)) {
      const messages = data.detail
        .map(function (item) {
          if (item && typeof item.msg === "string") return item.msg;
          if (item && typeof item.message === "string") return item.message;
          return "입력값을 확인해 주세요.";
        })
        .filter(Boolean);
      if (messages.length) return messages.join(" / ");
    }
    if (data && typeof data.message === "string" && data.message.trim()) {
      return data.message.trim();
    }
    if (response && response.status) {
      return "요청에 실패했습니다. (HTTP " + response.status + ")";
    }
    return "요청에 실패했습니다.";
  }

  async function apiFetch(path, options) {
    const opts = options || {};
    if (!RELAY_URL) {
      throw new ApiError("RELAY_URL이 설정되지 않았습니다.", 0, null);
    }
    const headers = new Headers(opts.headers || {});
    if (state.session && state.session.token) {
      headers.set("Authorization", "Bearer " + state.session.token);
    }
    let body = opts.body;
    if (body !== undefined && body !== null && typeof body !== "string") {
      body = JSON.stringify(body);
      headers.set("Content-Type", "application/json");
    }
    const fetchOptions = {
      method: opts.method || "GET",
      headers: headers,
      cache: "no-store"
    };
    if (body !== undefined && body !== null) fetchOptions.body = body;

    let response;
    try {
      response = await fetch(RELAY_URL + path, fetchOptions);
    } catch (err) {
      throw new ApiError("릴레이 서버에 연결하지 못했습니다. 네트워크나 서버 상태를 확인해 주세요.", 0, null);
    }

    const data = await parseJsonSafe(response);
    if (response.status === 401) {
      handleUnauthorized();
      throw new UnauthorizedError(extractErrorMessage(data, response));
    }
    if (!response.ok) {
      throw new ApiError(extractErrorMessage(data, response), response.status, data);
    }
    return data;
  }

  // -----------------------------------------------------------------------
  // Google 로그인 게이트
  // -----------------------------------------------------------------------

  function setupGoogleLogin() {
    if (!CONFIG_READY) {
      if (el.configWarning) el.configWarning.classList.remove("hidden");
      if (el.googleSignin) el.googleSignin.classList.add("hidden");
      return;
    }
    if (el.configWarning) el.configWarning.classList.add("hidden");
    if (el.googleSignin) el.googleSignin.classList.remove("hidden");
    if (state.googleInitialized) return;

    const googleAuth = window.google && window.google.accounts && window.google.accounts.id;
    if (!googleAuth) {
      state.googleInitAttempts += 1;
      if (state.googleInitAttempts > 48) {
        setLoginMessage("Google 로그인 스크립트를 불러오지 못했습니다. 새로고침 후 다시 시도해 주세요.", false);
        return;
      }
      window.setTimeout(setupGoogleLogin, 250);
      return;
    }

    state.googleInitialized = true;
    try {
      googleAuth.initialize({
        client_id: CLIENT_ID,
        callback: handleGoogleCredential,
        ux_mode: "popup",
        auto_select: false
      });
      el.googleSignin.textContent = "";
      googleAuth.renderButton(el.googleSignin, {
        theme: "outline",
        size: "large",
        shape: "pill",
        text: "signin_with",
        locale: "ko",
        width: 300
      });
    } catch (err) {
      state.googleInitialized = false;
      setLoginMessage("Google 로그인 초기화에 실패했습니다. 설정을 확인해 주세요.", false);
    }
  }

  async function handleGoogleCredential(response) {
    const credential = response && response.credential;
    if (!credential) {
      setLoginMessage("Google 로그인 응답을 받지 못했습니다. 다시 시도해 주세요.", false);
      return;
    }
    setLoginMessage("로그인 확인 중…", true);
    try {
      const res = await fetch(RELAY_URL + "/api/auth/google", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id_token: credential }),
        cache: "no-store"
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        throw new Error(extractErrorMessage(data, res));
      }
      const expiresAt = data.expires_at ? Date.parse(data.expires_at) : Date.now() + (Number(data.expires_in) || 720 * 3600) * 1000;
      const session = {
        token: data.token,
        email: data.email,
        expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + 720 * 3600 * 1000
      };
      writeStoredSession(session);
      state.session = session;
      setLoginMessage("", false);
      enterApp();
    } catch (err) {
      setLoginMessage(err.message || "로그인에 실패했습니다.", false);
    }
  }

  function resetRuntimeState() {
    stopPolling();
    state.refreshInFlight = null;
    state.hasLoaded = false;
    state.feed = null;
    state.ackedIds.clear();
    state.ackInFlight.clear();
    state.expandedRelays.clear();
    state.localStatus = null;
    state.sendingOffice = false;
    state.sendingRoom = false;
    state.promptRules = "";
    state.promptUpdatedAt = null;
    state.promptMaxLength = PROMPT_DEFAULT_MAX;
    state.promptSavedIsDefault = true;
    state.promptLoaded = false;
    state.promptLoading = false;
    state.promptSaving = false;
    state.promptStatus = null;
    if (el.promptInput) {
      el.promptInput.value = "";
      el.promptInput.disabled = false;
    }
    if (el.promptMeta) el.promptMeta.textContent = "";
    updatePromptCounter();
    renderPromptStatus();
    setSending("office", false);
    setSending("room", false);
  }

  function showLoginScreen(message, ok) {
    if (el.officeApp) el.officeApp.classList.add("hidden");
    if (el.loginScreen) el.loginScreen.classList.remove("hidden");
    setLoginMessage(message || "", Boolean(ok));
    setupGoogleLogin();
  }

  function handleUnauthorized() {
    if (!state.loggedIn && !state.session) {
      clearStoredFeedCache();
      showLoginScreen("세션이 만료되었습니다. 다시 로그인해 주세요.", false);
      return;
    }
    state.loggedIn = false;
    state.session = null;
    clearStoredSession();
    clearStoredFeedCache();
    resetRuntimeState();
    try {
      if (window.google && window.google.accounts && window.google.accounts.id) {
        window.google.accounts.id.disableAutoSelect();
      }
    } catch (ignored) {}
    showLoginScreen("세션이 만료되었습니다. 다시 로그인해 주세요.", false);
  }

  function logout() {
    state.loggedIn = false;
    state.session = null;
    clearStoredSession();
    clearStoredFeedCache();
    resetRuntimeState();
    try {
      if (window.google && window.google.accounts && window.google.accounts.id) {
        window.google.accounts.id.disableAutoSelect();
      }
    } catch (ignored) {}
    showLoginScreen("로그아웃되었습니다.", true);
  }

  function enterApp() {
    if (!state.session) return;
    state.loggedIn = true;
    state.activeTab = "office";
    // 로그인 중 받아 둔 대화가 있으면 서버 피드를 기다리지 않고 먼저 보여 준다.
    const cachedMessages = readStoredFeedCache(currentEmail());
    state.feed = { messages: cachedMessages, tasks: [], meetings: [] };
    state.hasLoaded = false;
    state.localStatus = null;
    state.excludeGemini = false;
    state.roomMode = "one_shot";
    state.turns = 4;
    state.promptRules = "";
    state.promptUpdatedAt = null;
    state.promptMaxLength = PROMPT_DEFAULT_MAX;
    state.promptSavedIsDefault = true;
    state.promptLoaded = false;
    state.promptLoading = false;
    state.promptSaving = false;
    state.promptStatus = null;
    if (el.promptInput) {
      el.promptInput.value = "";
      el.promptInput.disabled = false;
      el.promptInput.maxLength = PROMPT_DEFAULT_MAX;
    }
    if (el.promptMeta) el.promptMeta.textContent = "";
    updatePromptCounter();
    renderPromptStatus();
    setPromptBusy(false);

    if (el.userEmail) el.userEmail.textContent = state.session.email || "";
    if (el.loginScreen) el.loginScreen.classList.add("hidden");
    if (el.officeApp) el.officeApp.classList.remove("hidden");

    syncExcludePills();
    applyRoomModeUI();
    applyTurnsUI();
    applyTabUI();
    renderAll();
    scrollActiveToBottom();

    refreshFeed({ force: true }).then(function () {
      scrollActiveToBottom();
      schedulePoll();
    });
  }

  // -----------------------------------------------------------------------
  // 탭 / 모드 / 알약 컨트롤
  // -----------------------------------------------------------------------

  function applyTabUI() {
    el.tabButtons.forEach(function (button) {
      const isActive = button.dataset.tab === state.activeTab;
      button.classList.toggle("active", isActive);
      button.setAttribute("aria-selected", isActive ? "true" : "false");
    });
    Object.keys(el.panels).forEach(function (key) {
      if (el.panels[key]) el.panels[key].hidden = key !== state.activeTab;
    });
  }

  async function switchTab(tab) {
    if (tab !== "office" && tab !== "room" && tab !== "prompt") return;
    if (state.activeTab === tab) {
      scrollActiveToBottom();
      if (tab === "prompt" && state.loggedIn && !state.promptLoaded) loadPromptSettings();
      return;
    }
    state.activeTab = tab;
    applyTabUI();
    renderAll();
    scrollActiveToBottom();
    if (tab === "prompt" && state.loggedIn && !state.promptLoaded) {
      loadPromptSettings();
    }
    if (state.loggedIn) {
      await refreshFeed();
      scrollActiveToBottom();
      schedulePoll();
    }
  }

  function syncExcludePills() {
    const pressed = state.excludeGemini ? "true" : "false";
    const title = state.excludeGemini
      ? "켜짐: 제미나이를 제외하고 메타 뮤즈·피클 AI에게만 보냅니다."
      : "꺼짐: 제미나이를 포함합니다.";
    [el.officeExcludeGemini, el.roomExcludeGemini].forEach(function (button) {
      if (!button) return;
      button.setAttribute("aria-pressed", pressed);
      button.title = title;
      // 버튼 라벨은 항상 고정: "✨ 제미나이 제외"
    });
    updateRoomHints();
  }

  function toggleExcludeGemini() {
    state.excludeGemini = !state.excludeGemini;
    syncExcludePills();
    announce(state.excludeGemini ? "제미나이 제외가 켜졌습니다. 두 명에게만 전송합니다." : "제미나이 제외가 꺼졌습니다. 세 명에게 전송합니다.");
  }

  function setRoomMode(mode) {
    if (mode !== "one_shot" && mode !== "meeting") return;
    state.roomMode = mode;
    applyRoomModeUI();
    updateRoomHints();
  }

  function applyRoomModeUI() {
    el.modeButtons.forEach(function (button) {
      const active = button.dataset.mode === state.roomMode;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
    if (el.turnPills) el.turnPills.classList.toggle("is-muted", state.roomMode !== "meeting");
  }

  function setTurns(turns) {
    const numeric = Number(turns);
    if (![4, 6, 8].includes(numeric)) return;
    state.turns = numeric;
    applyTurnsUI();
    updateRoomHints();
  }

  function applyTurnsUI() {
    el.turnButtons.forEach(function (button) {
      const active = Number(button.dataset.turns) === state.turns;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  function updateRoomHints() {
    const includeGemini = !state.excludeGemini;
    let hint = "";
    let composerHint = "";
    if (state.roomMode === "meeting") {
      const order = includeGemini
        ? "메타 뮤즈 → 피클 AI → 제미나이"
        : "메타 뮤즈 → 피클 AI";
      hint = state.turns + "턴 자동 회의 · " + order + " 순환" + (includeGemini ? "" : " · 제미나이 제외");
      composerHint = state.turns + "턴 회의 주제를 입력하세요" + (includeGemini ? "" : " (제미나이 제외)");
    } else {
      hint = includeGemini
        ? "1회 질문 · 메타 뮤즈·피클 AI·제미나이에게 동시에 1회씩 질문"
        : "1회 질문 · 메타 뮤즈·피클 AI에게 동시에 1회씩 질문 (제미나이 제외)";
      composerHint = "세 명에게 동시에 질문합니다" + (includeGemini ? "" : " (제미나이 제외)");
    }
    if (el.roomModeHint) el.roomModeHint.textContent = hint;
    if (el.roomComposerHint) el.roomComposerHint.textContent = composerHint;
  }

  // -----------------------------------------------------------------------
  // 피드 동기화 & 폴링
  // -----------------------------------------------------------------------

  function normalizeFeed(data) {
    return {
      messages: Array.isArray(data && data.messages) ? data.messages : [],
      tasks: Array.isArray(data && data.tasks) ? data.tasks : [],
      meetings: Array.isArray(data && data.meetings) ? data.meetings : [],
      pending_count: data && typeof data.pending_count === "number" ? data.pending_count : 0
    };
  }

  async function refreshFeed(options) {
    const opts = options || {};
    if (!state.loggedIn || !RELAY_URL) return null;

    if (state.refreshInFlight) {
      if (!opts.force) return state.refreshInFlight;
      try { await state.refreshInFlight; } catch (ignored) {}
    }

    const task = (async function () {
      try {
        const data = await apiFetch("/api/agent-chat/feed?limit=100");
        const wasLoaded = state.hasLoaded;
        const serverFeed = normalizeFeed(data);
        // 서버 피드가 비어 있거나 재배포로 초기화됐어도 캐시된 대화를 합쳐서 보여 준다.
        const cached = readStoredFeedCache(currentEmail());
        serverFeed.messages = mergeFeedMessages(cached, serverFeed.messages);
        state.feed = serverFeed;
        state.hasLoaded = true;
        writeStoredFeedCache(state.feed.messages, currentEmail());
        if (state.localStatus && state.localStatus.source === "refresh") {
          state.localStatus = null;
        }
        renderAll();
        if (!wasLoaded) scrollActiveToBottom();
        return state.feed;
      } catch (err) {
        if (err.name === "UnauthorizedError") return null;
        state.localStatus = {
          kind: "error",
          text: err.message || "피드를 불러오지 못했습니다.",
          source: "refresh"
        };
        renderStatuses();
        return null;
      }
    })();

    state.refreshInFlight = task;
    try {
      return await task;
    } finally {
      if (state.refreshInFlight === task) state.refreshInFlight = null;
    }
  }

  function stopPolling() {
    if (state.pollTimer) {
      window.clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function schedulePoll(delay) {
    stopPolling();
    if (!state.loggedIn) return;
    const ms = typeof delay === "number" ? delay : (POLL_MS[state.activeTab] || 25000);
    state.pollTimer = window.setTimeout(async function () {
      state.pollTimer = null;
      if (!state.loggedIn) return;
      if (document.visibilityState === "hidden") {
        schedulePoll(ms);
        return;
      }
      await refreshFeed();
      schedulePoll();
    }, ms);
  }

  // -----------------------------------------------------------------------
  // 전송
  // -----------------------------------------------------------------------

  function setSending(which, sending) {
    if (which === "office") {
      state.sendingOffice = Boolean(sending);
      if (el.officeSend) {
        el.officeSend.disabled = state.sendingOffice;
        el.officeSend.textContent = state.sendingOffice ? "전송 중…" : "지시 보내기";
      }
    } else {
      state.sendingRoom = Boolean(sending);
      if (el.roomSend) {
        el.roomSend.disabled = state.sendingRoom;
        el.roomSend.textContent = state.sendingRoom ? "전송 중…" : "보내기";
      }
    }
  }

  async function handleSend(which) {
    if (!state.loggedIn) return;
    const isOffice = which === "office";
    const input = isOffice ? el.officeInput : el.roomInput;
    const sending = isOffice ? state.sendingOffice : state.sendingRoom;
    if (sending || !input) return;

    const text = input.value.trim();
    if (!text) {
      state.localStatus = {
        kind: "error",
        text: "보낼 내용을 입력해 주세요.",
        source: "send"
      };
      renderStatuses();
      input.focus();
      return;
    }

    let payload;
    if (isOffice) {
      const target = el.officeTarget ? el.officeTarget.value : "all";
      if (state.excludeGemini && target === "gemini") {
        state.localStatus = {
          kind: "error",
          text: "✨ 제미나이 제외가 켜져 있어 제미나이에게만 보낼 수 없습니다. 대상을 바꾸거나 제외를 꺼 주세요.",
          source: "send"
        };
        renderStatuses();
        return;
      }
      payload = {
        text: text,
        mode: "one_shot",
        target: target,
        include_gemini: !state.excludeGemini
      };
    } else if (state.roomMode === "meeting") {
      payload = {
        text: text,
        mode: "meeting",
        max_turns: state.turns,
        include_gemini: !state.excludeGemini
      };
    } else {
      payload = {
        text: text,
        mode: "one_shot",
        target: "all",
        include_gemini: !state.excludeGemini
      };
    }

    setSending(which, true);
    state.localStatus = null;
    renderStatuses();

    try {
      await apiFetch("/api/muse-chat/send", { method: "POST", body: payload });
      input.value = "";
      autoGrowInput(input);
      // 전송 직후 피드를 즉시 동기화한다.
      await refreshFeed({ force: true });
      scrollActiveToBottom();
      schedulePoll();
      announce("요청을 보냈습니다. 응답을 기다리는 중입니다.");
    } catch (err) {
      if (err.name === "UnauthorizedError") return;
      state.localStatus = {
        kind: "error",
        text: err.message || "전송하지 못했습니다.",
        source: "send"
      };
      renderStatuses();
    } finally {
      setSending(which, false);
    }
  }

  function autoGrowInput(textarea) {
    if (!textarea) return;
    textarea.style.height = "auto";
    const max = 160;
    const next = Math.min(textarea.scrollHeight, max);
    textarea.style.height = Math.max(next, 48) + "px";
  }

  // -----------------------------------------------------------------------
  // 렌더링
  // -----------------------------------------------------------------------

  function createDiv(className) {
    const node = document.createElement("div");
    if (className) node.className = className;
    return node;
  }

  function normalizeRole(role) {
    return Object.prototype.hasOwnProperty.call(AGENT_META, role) ? role : "system";
  }

  function formatTime(iso) {
    if (!iso) return "";
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "";
    try {
      return date.toLocaleTimeString("ko-KR", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false
      });
    } catch (err) {
      const hh = String(date.getHours()).padStart(2, "0");
      const mm = String(date.getMinutes()).padStart(2, "0");
      return hh + ":" + mm;
    }
  }

  function shortText(text, max) {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (clean.length <= max) return clean;
    return clean.slice(0, Math.max(0, max - 1)) + "…";
  }

  function buildBubbleRow(message, role) {
    const meta = AGENT_META[role] || AGENT_META.system;
    const isUser = role === "user";
    const row = createDiv("message-row " + role + (isUser ? " is-me" : ""));

    const avatar = createDiv("avatar " + role);
    avatar.textContent = meta.initial;
    avatar.setAttribute("aria-hidden", "true");

    const wrap = createDiv("bubble-wrap");
    const metaLine = createDiv("msg-meta");
    const name = document.createElement("span");
    name.className = "msg-name";
    name.textContent = meta.label;
    metaLine.appendChild(name);

    if (message.mode === "meeting") {
      const chip = document.createElement("span");
      chip.className = "turn-chip";
      if (isUser) {
        chip.textContent = "자동 회의 · " + (message.max_turns || state.turns) + "턴";
      } else {
        chip.textContent = (message.turn || 0) + "/" + (message.max_turns || "?") + "턴";
      }
      metaLine.appendChild(chip);
    } else if (isUser && message.include_gemini === false) {
      const chip = document.createElement("span");
      chip.className = "turn-chip";
      chip.textContent = "제미나이 제외";
      metaLine.appendChild(chip);
    }

    const time = document.createElement("span");
    time.className = "msg-time";
    time.textContent = formatTime(message.created_at);
    metaLine.appendChild(time);

    const bubble = createDiv("bubble");
    bubble.textContent = message.text || "";

    wrap.appendChild(metaLine);
    wrap.appendChild(bubble);
    row.appendChild(avatar);
    row.appendChild(wrap);
    return row;
  }

  function buildCollapsedRelay(message, role) {
    const meta = AGENT_META[role] || AGENT_META.system;
    const wrapper = createDiv("relay-collapse");
    const expanded = state.expandedRelays.has(message.id);
    wrapper.classList.toggle("expanded", expanded);

    const button = document.createElement("button");
    button.type = "button";
    button.className = "relay-badge";
    button.setAttribute("aria-expanded", expanded ? "true" : "false");

    const arrow = document.createElement("span");
    arrow.className = "relay-arrow";
    arrow.setAttribute("aria-hidden", "true");
    arrow.textContent = "▾";

    const label = document.createElement("span");
    const turn = Number(message.turn || 0);
    label.textContent = turn + "턴 · " + meta.label + " 중계 발언";

    button.appendChild(label);
    button.appendChild(arrow);

    const detail = createDiv("relay-detail");
    detail.hidden = !expanded;
    detail.appendChild(buildBubbleRow(message, role));

    button.addEventListener("click", function () {
      const isOpen = detail.hidden; // hidden -> 지금 연다
      detail.hidden = !isOpen;
      wrapper.classList.toggle("expanded", isOpen);
      button.setAttribute("aria-expanded", isOpen ? "true" : "false");
      if (isOpen) state.expandedRelays.add(message.id);
      else state.expandedRelays.delete(message.id);
    });

    wrapper.appendChild(button);
    wrapper.appendChild(detail);
    return wrapper;
  }

  function buildMessageNode(message, collapse) {
    const role = normalizeRole(message.role || message.sender);
    if (role === "system") {
      const row = createDiv("message-row system");
      const line = createDiv("system-line" + (message.status === "error" ? " is-error" : ""));
      line.textContent = message.text || "";
      row.appendChild(line);
      return row;
    }
    if (collapse && message.mode === "meeting" && role !== "user" && Number(message.turn || 0) >= 2) {
      return buildCollapsedRelay(message, role);
    }
    return buildBubbleRow(message, role);
  }

  function isNearBottom(container) {
    return container.scrollHeight - container.scrollTop - container.clientHeight < 90;
  }

  function renderMessages(container, messages, options) {
    if (!container) return;
    const opts = options || {};
    const wasNearBottom = isNearBottom(container);
    container.textContent = "";

    if (!messages.length) {
      const empty = createDiv("empty-state");
      const title = document.createElement("strong");
      title.textContent = opts.emptyTitle || "아직 대화가 없습니다.";
      const desc = document.createElement("span");
      desc.textContent = opts.emptyText || "";
      empty.appendChild(title);
      if (opts.emptyText) empty.appendChild(desc);
      container.appendChild(empty);
      return;
    }

    const fragment = document.createDocumentFragment();
    messages.forEach(function (message) {
      fragment.appendChild(buildMessageNode(message, Boolean(opts.collapse)));
    });
    container.appendChild(fragment);
    if (wasNearBottom) {
      container.scrollTop = container.scrollHeight;
    }
  }

  function latestConversationId(messages) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i] && messages[i].conversation_id) {
        return messages[i].conversation_id;
      }
    }
    return null;
  }

  function buildStatusItems(kind) {
    const items = [];
    const feed = state.feed || { messages: [], tasks: [], meetings: [] };
    const tasks = feed.tasks || [];
    const pendingTasks = tasks.filter(function (task) {
      return task && (task.status === "pending" || task.status === "processing");
    });

    if (pendingTasks.length > 0) {
      const uniqueTargets = [];
      pendingTasks.forEach(function (task) {
        const target = task.target;
        if (target && !uniqueTargets.includes(target)) uniqueTargets.push(target);
      });
      if (uniqueTargets.length > 0) {
        const names = uniqueTargets.map(function (target) {
          return (AGENT_META[target] && AGENT_META[target].label) || target;
        });
        const suffix = pendingTasks.length > names.length ? " (" + pendingTasks.length + "건)" : "";
        items.push({
          className: "status-pending",
          text: "대기 중 " + names.length + "명 · " + names.join(", ") + suffix
        });
      }
    }

    const conversationId = latestConversationId(feed.messages || []);
    const failedTasks = tasks.filter(function (task) {
      return task && task.status === "failed" &&
        (!conversationId || task.conversation_id === conversationId);
    });
    if (failedTasks.length > 0) {
      const failedByTarget = new Map();
      failedTasks.forEach(function (task) {
        const target = task.target || "에이전트";
        if (!failedByTarget.has(target)) {
          const label = (AGENT_META[target] && AGENT_META[target].label) || target;
          const error = shortText(task.error || "응답 실패", 90);
          failedByTarget.set(target, label + " (" + error + ")");
        }
      });
      items.push({
        className: "status-fail",
        text: "일부 실패 · " + Array.from(failedByTarget.values()).join(" / ")
      });
    }

    if (state.localStatus && state.localStatus.text) {
      items.push({
        className: state.localStatus.kind === "ok" ? "status-ok" : "status-error",
        text: state.localStatus.text
      });
    }
    return items;
  }

  function renderStatus(container) {
    if (!container) return;
    const items = buildStatusItems();
    container.textContent = "";
    items.forEach(function (item) {
      const chip = document.createElement("span");
      chip.className = "status-chip " + item.className;
      chip.textContent = item.text;
      container.appendChild(chip);
    });
  }

  function renderStatuses() {
    renderStatus(el.officeStatus);
    renderStatus(el.roomStatus);
  }

  function maybeAck() {
    const feed = state.feed;
    if (!feed || !state.loggedIn || !Array.isArray(feed.messages)) return;
    const targets = [];
    feed.messages.forEach(function (message) {
      if (!message || !message.id) return;
      if (message.kind === "user" || message.role === "user") return;
      if (message.acknowledged) return;
      if (state.ackedIds.has(message.id) || state.ackInFlight.has(message.id)) return;
      targets.push(message.id);
    });
    if (!targets.length) return;

    targets.forEach(function (id) { state.ackInFlight.add(id); });
    apiFetch("/api/muse-chat/ack", { method: "POST", body: { ids: targets } })
      .then(function () {
        const targetSet = new Set(targets);
        targets.forEach(function (id) {
          state.ackedIds.add(id);
          state.ackInFlight.delete(id);
        });
        if (state.feed && Array.isArray(state.feed.messages)) {
          state.feed.messages.forEach(function (message) {
            if (message && targetSet.has(message.id)) message.acknowledged = true;
          });
          writeStoredFeedCache(state.feed.messages, currentEmail());
        }
      })
      .catch(function (err) {
        targets.forEach(function (id) { state.ackInFlight.delete(id); });
        if (err && err.name === "UnauthorizedError") return;
        // ack 실패는 다음 피드 동기화 때 다시 시도한다.
      });
  }

  function renderAll() {
    const feed = state.feed || { messages: [], tasks: [], meetings: [] };
    renderMessages(el.officeMessages, feed.messages || [], {
      collapse: false,
      emptyTitle: "아직 지시 내역이 없습니다.",
      emptyText: "위에서 대상을 고르고 질문을 보내 보세요. 전체를 고르면 세 명에게 동시에 전달됩니다."
    });
    renderMessages(el.roomMessages, feed.messages || [], {
      collapse: true,
      emptyTitle: "채팅방이 조용합니다.",
      emptyText: "1회 질문은 세 명에게 동시에, 자동 회의는 정해진 턴만큼 이어서 토론합니다. 2턴 이후 중계 발언은 한 줄 배지로 접힙니다."
    });
    renderStatuses();
    // 화면에 그린 직후 읽음(ack)을 보낸다.
    maybeAck();
  }

  function scrollActiveToBottom() {
    const container = state.activeTab === "office"
      ? el.officeMessages
      : (state.activeTab === "room" ? el.roomMessages : null);
    if (!container) return;
    const run = function () {
      container.scrollTop = container.scrollHeight;
    };
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(run);
    } else {
      window.setTimeout(run, 0);
    }
  }

  // -----------------------------------------------------------------------
  // 탭 3: 프롬프트 (3자 공통 규칙)
  // -----------------------------------------------------------------------

  function updatePromptCounter() {
    if (!el.promptInput) return;
    const len = el.promptInput.value.length;
    const max = state.promptMaxLength || PROMPT_DEFAULT_MAX;
    if (el.promptCount) {
      el.promptCount.textContent = len + " / " + max + "자";
      el.promptCount.classList.toggle("is-limit", len >= max);
    }
  }

  function setPromptStatus(kind, text) {
    state.promptStatus = text ? { kind: kind || "ok", text: text } : null;
    renderPromptStatus();
  }

  function renderPromptStatus() {
    if (!el.promptStatus) return;
    el.promptStatus.textContent = "";
    if (!state.promptStatus) return;
    const chip = document.createElement("span");
    chip.className = "status-chip " + (state.promptStatus.kind === "ok" ? "status-ok" : "status-error");
    chip.textContent = state.promptStatus.text;
    el.promptStatus.appendChild(chip);
  }

  function setPromptBusy(busy) {
    const disabled = Boolean(busy);
    if (el.promptInput) el.promptInput.disabled = disabled;
    if (el.promptSave) {
      el.promptSave.disabled = disabled;
      el.promptSave.textContent = state.promptSaving ? "저장 중…" : "규칙 저장";
    }
    if (el.promptReset) el.promptReset.disabled = disabled;
  }

  function formatDateTime(iso) {
    if (!iso) return "";
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "";
    try {
      return date.toLocaleString("ko-KR", {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false
      });
    } catch (err) {
      return "";
    }
  }

  function renderPromptMeta() {
    if (!el.promptMeta) return;
    if (state.promptSavedIsDefault) {
      el.promptMeta.textContent = "현재 기본값(규칙 없음) · 기존 프롬프트 그대로 동작";
      return;
    }
    const when = formatDateTime(state.promptUpdatedAt);
    el.promptMeta.textContent = "현재 저장된 규칙" + (when ? " · 마지막 저장 " + when : "");
  }

  function applyPromptSettings(data) {
    const rules = data && typeof data.common_rules === "string" ? data.common_rules : "";
    const max = data && typeof data.max_length === "number" && data.max_length > 0
      ? data.max_length
      : PROMPT_DEFAULT_MAX;
    state.promptMaxLength = max;
    state.promptRules = rules;
    state.promptUpdatedAt = data && data.updated_at ? data.updated_at : null;
    state.promptSavedIsDefault = !(data && data.is_default === false);
    if (el.promptInput) {
      el.promptInput.maxLength = max;
      el.promptInput.value = rules;
    }
    updatePromptCounter();
    renderPromptMeta();
  }

  async function loadPromptSettings(options) {
    const opts = options || {};
    if (!state.loggedIn || !RELAY_URL) return;
    if (state.promptLoading && !opts.force) return;
    state.promptLoading = true;
    setPromptBusy(true);
    try {
      const data = await apiFetch("/api/settings/prompt");
      applyPromptSettings(data);
      state.promptLoaded = true;
      setPromptStatus(null);
    } catch (err) {
      if (err.name === "UnauthorizedError") return;
      setPromptStatus("error", err.message || "공통 규칙을 불러오지 못했습니다.");
    } finally {
      state.promptLoading = false;
      setPromptBusy(state.promptSaving);
    }
  }

  async function savePromptSettings() {
    if (!state.loggedIn || state.promptSaving || state.promptLoading) return;
    if (!el.promptInput) return;
    const value = el.promptInput.value;
    const max = state.promptMaxLength || PROMPT_DEFAULT_MAX;
    if (value.length > max) {
      setPromptStatus("error", "공통 규칙은 " + max + "자 이하여야 합니다.");
      return;
    }
    state.promptSaving = true;
    setPromptBusy(true);
    try {
      const data = await apiFetch("/api/settings/prompt", {
        method: "PUT",
        body: { common_rules: value }
      });
      applyPromptSettings(data);
      state.promptLoaded = true;
      setPromptStatus("ok", "공통 규칙을 저장했습니다. 다음 질문과 회의부터 바로 반영됩니다.");
      announce("공통 규칙을 저장했습니다.");
    } catch (err) {
      if (err.name === "UnauthorizedError") return;
      setPromptStatus("error", err.message || "공통 규칙을 저장하지 못했습니다.");
    } finally {
      state.promptSaving = false;
      setPromptBusy(false);
    }
  }

  async function resetPromptSettings() {
    if (!state.loggedIn || state.promptSaving || state.promptLoading) return;
    state.promptSaving = true;
    setPromptBusy(true);
    try {
      const data = await apiFetch("/api/settings/prompt", {
        method: "PUT",
        body: { reset: true }
      });
      applyPromptSettings(data);
      state.promptLoaded = true;
      setPromptStatus("ok", "기본값(규칙 없음)으로 복원했습니다.");
      announce("공통 규칙을 기본값으로 복원했습니다.");
    } catch (err) {
      if (err.name === "UnauthorizedError") return;
      setPromptStatus("error", err.message || "기본값으로 복원하지 못했습니다.");
    } finally {
      state.promptSaving = false;
      setPromptBusy(false);
    }
  }

  // -----------------------------------------------------------------------
  // 이벤트 바인딩 & 초기화
  // -----------------------------------------------------------------------

  function bindEvents() {
    if (el.logoutBtn) el.logoutBtn.addEventListener("click", logout);

    el.tabButtons.forEach(function (button) {
      button.addEventListener("click", function () {
        switchTab(button.dataset.tab);
      });
    });

    if (el.officeForm) {
      el.officeForm.addEventListener("submit", function (event) {
        event.preventDefault();
        handleSend("office");
      });
    }
    if (el.roomForm) {
      el.roomForm.addEventListener("submit", function (event) {
        event.preventDefault();
        handleSend("room");
      });
    }
    if (el.promptForm) {
      el.promptForm.addEventListener("submit", function (event) {
        event.preventDefault();
        savePromptSettings();
      });
    }
    if (el.promptInput) {
      el.promptInput.addEventListener("input", updatePromptCounter);
    }
    if (el.promptReset) {
      el.promptReset.addEventListener("click", resetPromptSettings);
    }

    [el.officeInput, el.roomInput].forEach(function (textarea) {
      if (!textarea) return;
      textarea.addEventListener("input", function () { autoGrowInput(textarea); });
      textarea.addEventListener("keydown", function (event) {
        if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
          event.preventDefault();
          if (textarea.form && typeof textarea.form.requestSubmit === "function") {
            textarea.form.requestSubmit();
          } else if (textarea === el.officeInput) {
            handleSend("office");
          } else {
            handleSend("room");
          }
        }
      });
    });

    [el.officeExcludeGemini, el.roomExcludeGemini].forEach(function (button) {
      if (!button) return;
      button.addEventListener("click", toggleExcludeGemini);
    });

    el.modeButtons.forEach(function (button) {
      button.addEventListener("click", function () {
        setRoomMode(button.dataset.mode);
      });
    });

    el.turnButtons.forEach(function (button) {
      button.addEventListener("click", function () {
        setTurns(button.dataset.turns);
      });
    });

    document.addEventListener("visibilitychange", function () {
      if (!state.loggedIn) return;
      if (document.visibilityState === "visible") {
        refreshFeed().then(function () {
          schedulePoll();
        });
      } else {
        stopPolling();
      }
    });

    window.addEventListener("online", function () {
      if (!state.loggedIn) return;
      refreshFeed().then(function () {
        schedulePoll();
      });
    });

    window.addEventListener("beforeunload", stopPolling);
  }

  function init() {
    bindEvents();
    syncExcludePills();
    applyRoomModeUI();
    applyTurnsUI();
    applyTabUI();

    const stored = readStoredSession();
    if (CONFIG_READY && stored.session) {
      state.session = stored.session;
      enterApp();
      return;
    }
    // 로그인 상태가 아니면(만료 포함) 대화 캐시도 지운다.
    clearStoredFeedCache();
    if (stored.expired) {
      setLoginMessage("세션이 만료되었습니다. 다시 로그인해 주세요.", false);
    }
    setupGoogleLogin();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
