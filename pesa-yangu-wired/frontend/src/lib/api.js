/**
 * frontend/src/lib/api.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Axios client wired to the Pesa Yangu backend.
 * VITE_API_URL is set in Vercel environment variables.
 * Falls back to /api/v1 for local dev (Vite proxy handles it).
 */
import axios from "axios";

export const BASE_URL =
  import.meta.env.VITE_API_URL || "/api/v1";

const client = axios.create({
  baseURL: BASE_URL,
  timeout: 20000,
  headers: { "Content-Type": "application/json" },
});

// ── Attach JWT ────────────────────────────────────────────────────────────────
client.interceptors.request.use((config) => {
  const token = localStorage.getItem("py_access_token");
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

// ── Auto-refresh expired token ────────────────────────────────────────────────
let refreshing = false;
let waitQueue  = [];

// Timestamp of the last successful write (POST/PATCH/PUT/DELETE). Lets a
// slow background refresh (see App.jsx loadData) detect that the user made
// a change — e.g. a transfer — while the refresh was still in flight, so it
// can discard its now-stale snapshot instead of overwriting newer local
// state and silently reverting the change.
let lastMutationAt = 0;
export const getLastMutationAt = () => lastMutationAt;

client.interceptors.response.use(
  (res) => {
    const method = res.config?.method?.toLowerCase();
    if (method && method !== "get" && !res.config?.skipMutationTracking) lastMutationAt = Date.now();
    return res;
  },
  async (err) => {
    const original = err.config;
    if (err.response?.status === 401 && !original._retry) {
      if (refreshing) {
        return new Promise((resolve, reject) =>
          waitQueue.push({ resolve, reject })
        ).then(() => client(original));
      }
      original._retry = true;
      refreshing = true;
      try {
        const rt = localStorage.getItem("py_refresh_token");
        if (!rt) throw new Error("no refresh token");
        const { data } = await axios.post(`${BASE_URL}/auth/refresh`, {
          refreshToken: rt,
        });
        localStorage.setItem("py_access_token", data.accessToken);
        waitQueue.forEach(({ resolve }) => resolve());
        waitQueue = [];
        return client(original);
      } catch {
        waitQueue.forEach(({ reject }) => reject(err));
        waitQueue = [];
        localStorage.removeItem("py_access_token");
        localStorage.removeItem("py_refresh_token");
        // Signal the app to show login screen
        window.dispatchEvent(new Event("py:logout"));
        return Promise.reject(err);
      } finally {
        refreshing = false;
      }
    }
    return Promise.reject(err);
  }
);

const unwrap = (p) => p.then((r) => r.data);

// ── Auth ──────────────────────────────────────────────────────────────────────
export const authApi = {
  register:       (p)           => unwrap(client.post("/auth/register", p)),
  login:          (p)           => unwrap(client.post("/auth/login",    p)),
  loginPin:       (p)           => unwrap(client.post("/auth/login-pin", p)),
  me:             ()            => unwrap(client.get("/auth/me")),
  deactivate:     ()            => unwrap(client.delete("/auth/account")),
  forgotPassword: (email)            => unwrap(client.post("/auth/forgot-password", { email })),
  resetPassword:  (token, password)  => unwrap(client.post("/auth/reset-password", { token, password })),
  updateProfile:  (patch)            => unwrap(client.patch("/auth/profile", patch)),
  setPin:         (pin, current_password) => unwrap(client.patch("/auth/pin", { pin, current_password })),
  verifyPin:      (pin)              => unwrap(client.post("/auth/verify-pin", { pin })),
  listPasskeys:   ()                 => unwrap(client.get("/auth/passkeys")),
  passkeyRegistrationOptions: (current_password) => unwrap(client.post("/auth/passkeys/registration-options", { current_password })),
  verifyPasskeyRegistration: (p)     => unwrap(client.post("/auth/passkeys/verify-registration", p)),
  passkeyAuthenticationOptions: ()   => unwrap(client.post("/auth/passkeys/authentication-options")),
  loginPasskey:   (p)                => unwrap(client.post("/auth/passkeys/verify-authentication", p)),
  removePasskey:  (credentialId, current_password) => unwrap(client.delete(`/auth/passkeys/${encodeURIComponent(credentialId)}`, { data: { current_password } })),
  resetData:      ()                 => unwrap(client.post("/auth/reset-data")),
  logout: () => {
    const rt = localStorage.getItem("py_refresh_token");
    localStorage.removeItem("py_access_token");
    localStorage.removeItem("py_refresh_token");
    return client.post("/auth/logout", { refreshToken: rt }).catch(() => {});
  },
};

// ── Wallets ───────────────────────────────────────────────────────────────────
export const walletsApi = {
  list:     ()         => unwrap(client.get("/wallets")),
  archived: ()         => unwrap(client.get("/wallets/archived")),
  create:   (p)        => unwrap(client.post("/wallets", p)),
  update:   (id, p)    => unwrap(client.patch(`/wallets/${id}`, p)),
  remove:   (id)       => unwrap(client.delete(`/wallets/${id}`)),
  transfer: (p)        => unwrap(client.post("/wallets/transfer", p)),
  splitWindfall: (p)   => unwrap(client.post("/wallets/split-windfall", p)),
};

// ── Transactions ──────────────────────────────────────────────────────────────
export const txApi = {
  list:      (params)  => unwrap(client.get("/transactions", { params })),
  create:    (p)       => unwrap(client.post("/transactions", p)),
  update:    (id, p)   => unwrap(client.patch(`/transactions/${id}`, p)),
  updateTransfer: (pairId, p) => unwrap(client.patch(`/transactions/transfer/${pairId}`, p)),
  remove:    (id)      => unwrap(client.delete(`/transactions/${id}`)),
  exportCSV: ()        => client.get("/transactions/export", { responseType: "blob" }),
  importCSV: (file)    => {
    const fd = new FormData();
    fd.append("file", file);
    return unwrap(
      client.post("/transactions/import", fd, {
        headers: { "Content-Type": "multipart/form-data" },
      })
    );
  },
};

// ── Categories ────────────────────────────────────────────────────────────────
export const catsApi = {
  list:     ()               => unwrap(client.get("/categories")),
  create:   (p)               => unwrap(client.post("/categories", p)),
  update:   (id, p)          => unwrap(client.patch(`/categories/${id}`, p)),
  remove:   (id)              => unwrap(client.delete(`/categories/${id}`)),
  allocate: (id, amount_kes) => unwrap(client.patch(`/categories/${id}/allocate`, { amount_kes })),
};

// ── Budgets ───────────────────────────────────────────────────────────────────
export const budgetsApi = {
  list:        (year, month) => unwrap(client.get("/budgets", { params: { year, month } })),
  set:         (p)           => unwrap(client.post("/budgets", p)),
  setMonthly:  (p)           => unwrap(client.post("/budgets/monthly", p)),
  removeMonthly: (category_id, year, month) => unwrap(client.delete("/budgets/monthly", { params: { category_id, year, month } })),
  trend:       (months)      => unwrap(client.get("/budgets/trend", { params: { months } })),
};

// ── Income Plans (percentage-based budgeting) ────────────────────────────────
export const incomePlansApi = {
  get: (year, month)               => unwrap(client.get("/income-plans", { params: { year, month } })),
  set: (year, month, gross_income_kes) => unwrap(client.post("/income-plans", { year, month, gross_income_kes })),
};

// ── Goals ─────────────────────────────────────────────────────────────────────
export const goalsApi = {
  list:   ()         => unwrap(client.get("/goals")),
  create: (p)        => unwrap(client.post("/goals", p)),
  update: (id, p)    => unwrap(client.patch(`/goals/${id}`, p)),
  fund:   (id, p)     => unwrap(client.post(`/goals/${id}/fund`, p)),
  updateContribution: (id, cid, p) => unwrap(client.patch(`/goals/${id}/contributions/${cid}`, p)),
  removeContribution: (id, cid)    => unwrap(client.delete(`/goals/${id}/contributions/${cid}`)),
  remove: (id)       => unwrap(client.delete(`/goals/${id}`)),
};

// ── Investments ───────────────────────────────────────────────────────────────
export const invsApi = {
  list:         ()         => unwrap(client.get("/investments")),
  create:       (p)        => unwrap(client.post("/investments", p)),
  update:       (id, p)    => unwrap(client.patch(`/investments/${id}`, p)),
  recordReturn:  (id, p)       => unwrap(client.post(`/investments/${id}/returns`, p)),
  removeReturn:  (id, rid)     => unwrap(client.delete(`/investments/${id}/returns/${rid}`)),
  remove:        (id)          => unwrap(client.delete(`/investments/${id}`)),
};

// ── Loans ─────────────────────────────────────────────────────────────────────
export const loansApi = {
  list:              ()           => unwrap(client.get("/loans")),
  create:            (p)          => unwrap(client.post("/loans", p)),
  update:            (id, p)      => unwrap(client.patch(`/loans/${id}`, p)),
  updateRepayment:   (id, rid, p) => unwrap(client.patch(`/loans/${id}/repayments/${rid}`, p)),
  removeRepayment:   (id, rid)    => unwrap(client.delete(`/loans/${id}/repayments/${rid}`)),
  remove:            (id)         => unwrap(client.delete(`/loans/${id}`)),
  recordRepayment: (id, p) => {
    const fd = new FormData();
    Object.entries(p).forEach(([k, v]) => {
      if (k === "files") v.forEach((f) => fd.append("files", f));
      else fd.append(k, String(v));
    });
    return unwrap(
      client.post(`/loans/${id}/repayments`, fd, {
        headers: { "Content-Type": "multipart/form-data" },
      })
    );
  },
  parseRepaymentStatement: (id, file) => {
    const fd = new FormData();
    fd.append("file", file);
    return unwrap(
      client.post(`/loans/${id}/repayments/parse`, fd, {
        headers: { "Content-Type": "multipart/form-data" },
      })
    );
  },
};

// ── Loans Given — money the user lends OUT to someone else ──────────────────
export const loansGivenApi = {
  list:            ()           => unwrap(client.get("/loans-given")),
  create:          (p)          => unwrap(client.post("/loans-given", p)),
  update:          (id, p)      => unwrap(client.patch(`/loans-given/${id}`, p)),
  recordRepayment: (id, p)      => unwrap(client.post(`/loans-given/${id}/repayments`, p)),
  updateRepayment: (id, rid, p) => unwrap(client.patch(`/loans-given/${id}/repayments/${rid}`, p)),
  removeRepayment: (id, rid)    => unwrap(client.delete(`/loans-given/${id}/repayments/${rid}`)),
  remove:          (id)         => unwrap(client.delete(`/loans-given/${id}`)),
};

// ── Recurring ─────────────────────────────────────────────────────────────────
export const recurApi = {
  list:   ()    => unwrap(client.get("/recurring")),
  create: (p)   => unwrap(client.post("/recurring", p)),
  toggle: (id)  => unwrap(client.patch(`/recurring/${id}/toggle`)),
  remove: (id)  => unwrap(client.delete(`/recurring/${id}`)),
};

// ── FX Rates ──────────────────────────────────────────────────────────────────
export const fxApi = {
  rates: () => unwrap(client.get("/fx-rates")),
};

// ── AI Advice ─────────────────────────────────────────────────────────────────
export const aiApi = {
  advice: (ctx) => unwrap(client.post("/ai/advice", { context: ctx })),
  listConversations:   ()              => unwrap(client.get("/ai/conversations")),
  createConversation:  (title)         => unwrap(client.post("/ai/conversations", { title })),
  getConversation:     (id)            => unwrap(client.get(`/ai/conversations/${id}`)),
  renameConversation:  (id, title)     => unwrap(client.patch(`/ai/conversations/${id}`, { title })),
  deleteConversation:  (id)            => unwrap(client.delete(`/ai/conversations/${id}`)),
  sendMessage:         (id, content, context) => unwrap(client.post(`/ai/conversations/${id}/messages`, { content, context })),
};

// ── Admin ─────────────────────────────────────────────────────────────────────
export const adminApi = {
  stats:         ()           => unwrap(client.get("/admin/stats")),
  users:         (search)     => unwrap(client.get("/admin/users", { params: { search } })),
  updateUser:    (id, patch)  => unwrap(client.patch(`/admin/users/${id}`, patch)),
  deleteUser:    (id)         => unwrap(client.delete(`/admin/users/${id}`)),
  tickets:       (status)     => unwrap(client.get("/admin/tickets", { params: { status } })),
  getTicket:     (id)         => unwrap(client.get(`/admin/tickets/${id}`)),
  replyTicket:   (id, patch)  => unwrap(client.patch(`/admin/tickets/${id}`, patch)),
  audit:         ()           => unwrap(client.get("/admin/audit")),
};

// ── Support Tickets (user) ────────────────────────────────────────────────────
export const ticketsApi = {
  list:       ()           => unwrap(client.get("/tickets")),
  create:     (p)          => unwrap(client.post("/tickets", p)),
  get:        (id)         => unwrap(client.get(`/tickets/${id}`)),
  addMessage: (id, msg)    => unwrap(client.post(`/tickets/${id}/messages`, { message: msg })),
  reopen:     (id)         => unwrap(client.post(`/tickets/${id}/reopen`)),
  rate:       (id, rating) => unwrap(client.post(`/tickets/${id}/rate`, { rating })),
};

// ── Billing ───────────────────────────────────────────────────────────────────
export const billingApi = {
  plans:     ()    => unwrap(client.get("/billing/plans")),
  subscribe: (p)   => unwrap(client.post("/billing/subscribe", p)),
  cancel:    ()    => unwrap(client.post("/billing/cancel")),
};

// ── Reconcile ─────────────────────────────────────────────────────────────────
export const reconcileApi = {
  parse: (walletId, file) => {
    const fd = new FormData();
    fd.append("file", file);
    fd.append("walletId", walletId);
    return unwrap(
      client.post("/reconcile/parse", fd, {
        headers: { "Content-Type": "multipart/form-data" },
      })
    );
  },
  confirm: (rows, walletId) =>
    unwrap(client.post("/reconcile/confirm", { rows, walletId })),
};

// ── Insurance ─────────────────────────────────────────────────────────────────
export const insuranceApi = {
  list:          ()         => unwrap(client.get("/insurance")),
  create:        (p)        => unwrap(client.post("/insurance", p)),
  update:        (id, p)    => unwrap(client.patch(`/insurance/${id}`, p)),
  remove:        (id)       => unwrap(client.delete(`/insurance/${id}`)),
  recordPayment: (id, p)    => unwrap(client.post(`/insurance/${id}/payments`, p)),
  removePayment: (id, pid)  => unwrap(client.delete(`/insurance/${id}/payments/${pid}`)),
};

// ── Household (linked couple accounts) ───────────────────────────────────────
export const householdApi = {
  get:      ()     => unwrap(client.get("/household")),
  invite:   ()     => unwrap(client.post("/household/invite")),
  accept:   (code) => unwrap(client.post("/household/accept", { code })),
  leave:    ()     => unwrap(client.post("/household/leave")),
  dissolve: ()     => unwrap(client.post("/household/dissolve")),
};

// ── Push notifications ─────────────────────────────────────────────────────────
export const pushApi = {
  // skipMutationTracking: this fires silently on every page load to keep
  // the server-side subscription in sync — it's not a user-initiated data
  // change, so it must not trip loadData's "discard stale refresh" guard
  // (see lastMutationAt above), which otherwise silently drops a real,
  // freshly-fetched wallets/transactions snapshot on every single load.
  getVapidKey:  ()    => unwrap(client.get("/push/vapid-public-key")),
  subscribe:    (sub) => unwrap(client.post("/push/subscribe", sub, { skipMutationTracking: true })),
  unsubscribe:  (endpoint) => unwrap(client.delete("/push/subscribe", { data: { endpoint }, skipMutationTracking: true })),
};

export default client;
