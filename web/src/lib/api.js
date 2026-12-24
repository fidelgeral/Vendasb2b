const API_URL = import.meta.env.VITE_API_URL || "http://localhost:4000";
const TOKEN_KEY = "vendasb2b_token";
const SESSION_KEY = "vendasb2b_session";
const REFRESH_KEY = "vendasb2b_refresh";

export function getToken() {
  return localStorage.getItem(TOKEN_KEY) || "";
}
export function getSession() {
  try {
    return JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
  } catch {
    return null;
  }
}
export function setSession(token, session) {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(SESSION_KEY, JSON.stringify(session));
}
export function setRefreshToken(rt) {
  if (rt) localStorage.setItem(REFRESH_KEY, rt);
  else localStorage.removeItem(REFRESH_KEY);
}
export function getRefreshToken() {
  return localStorage.getItem(REFRESH_KEY) || "";
}
export function clearSession() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(SESSION_KEY);
  localStorage.removeItem(REFRESH_KEY);
  try {
    Object.keys(localStorage).filter((k) => k.startsWith("vendasb2b_store_")).forEach((k) => localStorage.removeItem(k));
  } catch { /* ignore */ }
}

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function request(method, path, body, retried = false) {
  const headers = { "Content-Type": "application/json" };
  const token = getToken();
  if (token) headers.Authorization = "Bearer " + token;
  let res;
  try {
    res = await fetch(API_URL + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new ApiError("Sem ligação ao servidor. Verifique a sua internet e tente novamente.", 0);
  }
  const isJson = (res.headers.get("content-type") || "").includes("application/json");
  const data = isJson ? await res.json().catch(() => ({})) : null;
  if (!res.ok) {
    if (res.status === 401) {
      const isLogin = path === "/api/auth/login" || path === "/api/super/login";
      const refreshed = !retried && !isLogin && (await tryRefresh());
      if (refreshed === "network") throw new ApiError("Sem ligação ao servidor. Verifique a sua internet e tente novamente.", 0);
      if (refreshed) return request(method, path, body, true);
      // Um 401 num pedido de login (ex.: senha errada na troca de utilizador)
      // não pode apagar a sessão que já está activa.
      if (!isLogin) clearSession();
    }
    throw new ApiError((data && data.error) || `Erro (${res.status})`, res.status);
  }
  return data;
}

let refreshing = null;
async function tryRefresh() {
  const rt = getRefreshToken();
  if (!rt) return false;
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const res = await fetch(API_URL + "/api/auth/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: rt }),
      });
      if (!res.ok) return false;
      const data = await res.json();
      localStorage.setItem(TOKEN_KEY, data.token);
      if (data.refreshToken) localStorage.setItem(REFRESH_KEY, data.refreshToken);
      return true;
    } catch { return "network"; } // falha de rede: não é recusa do servidor, a sessão mantém-se
    finally { refreshing = null; }
  })();
  return refreshing;
}

const get = (path) => request("GET", path);
const post = (path, body) => request("POST", path, body);
const patch = (path, body) => request("PATCH", path, body);
const put = (path, body) => request("PUT", path, body);
const del = (path) => request("DELETE", path);

export const auth = {
  superLogin: (email, password) => post("/api/super/login", { email, password }).then((d) => { if (d.refreshToken) setRefreshToken(d.refreshToken); return d; }),
  login: (email, password) => post("/api/auth/login", { email, password }).then((d) => { if (d.refreshToken) setRefreshToken(d.refreshToken); return d; }),
  logout: () => { const rt = getRefreshToken(); clearSession(); if (rt) post("/api/auth/logout", { refreshToken: rt }).catch(() => {}); },
  forgotPassword: (email) => post("/api/auth/forgot-password", { email }),
  resetPassword: (email, code, newPassword) => post("/api/auth/reset-password", { email, code, newPassword }),
  createDemo: (data) => post("/api/auth/demo", data),
  webauthnRegisterOptions: () => post("/api/webauthn/register/options", {}),
  webauthnRegisterVerify: (credential, deviceName) => post("/api/webauthn/register/verify", { credential, deviceName }),
  webauthnLoginOptions: (email) => post("/api/webauthn/login/options", { email }),
  webauthnLoginVerify: (credential, employeeId) => post("/api/webauthn/login/verify", { credential, employeeId }).then((d) => { if (d.refreshToken) setRefreshToken(d.refreshToken); return d; }),
  webauthnCredentials: () => get("/api/webauthn/credentials"),
  webauthnDeleteCredential: (id) => del(`/api/webauthn/credentials/${id}`),
};

export const superApi = {
  listBusinesses: () => get("/api/super/businesses").then((d) => d.businesses),
  createBusiness: (payload) => post("/api/super/businesses", payload).then((d) => d.business),
  renameBusiness: (id, name) => patch(`/api/super/businesses/${id}`, { name }).then((d) => d.business),
  toggleActive: (id) => patch(`/api/super/businesses/${id}/toggle-active`).then((d) => d.business),
  deleteBusiness: (id) => del(`/api/super/businesses/${id}`),
  // Mensalidades
  pendingSubmissions: () => get("/api/super/billing/submissions").then((d) => d.submissions),
  setPlan: (id, payload) => patch(`/api/super/billing/${id}/plan`, payload),
  suspend: (id) => post(`/api/super/billing/${id}/suspend`),
  reactivate: (id) => post(`/api/super/billing/${id}/reactivate`),
  confirmSubmission: (subId) => post(`/api/super/billing/submissions/${subId}/confirm`),
  rejectSubmission: (subId) => post(`/api/super/billing/submissions/${subId}/reject`),
  // Demos
  listDemos: () => get("/api/super/billing/demos").then((d) => d.demos),
  activateDemo: (id) => post(`/api/super/billing/demos/${id}/activate`),
  deleteDemo: (id) => del(`/api/super/billing/demos/${id}`),
  // Comprovativos com foto
  listProofs: () => get("/api/super/billing/proofs").then((d) => d.proofs),
  confirmProof: (id) => post(`/api/super/billing/proofs/${id}/confirm`),
  rejectProof: (id) => post(`/api/super/billing/proofs/${id}/reject`),
  // Factura
  getInvoiceData: (id) => get(`/api/super/billing/${id}/invoice-data`),
};

// Cliente da API de um negócio — cada método devolve o "store" já actualizado.
export function businessApi(businessId) {
  const base = `/api/businesses/${businessId}`;
  const s = (p) => p.then((d) => d.store);
  return {
    getStore: () => get(`${base}/store`).then((d) => d.store),
    getHistory: (from, to) => get(`${base}/history?from=${from || ""}&to=${to || ""}`),
    getProductsPaginated: (page = 1, limit = 50, search = "", category = "") =>
      get(`${base}/products/paginated?page=${page}&limit=${limit}&search=${encodeURIComponent(search)}&category=${encodeURIComponent(category)}`),

    createProduct: (payload) => s(post(`${base}/products`, payload)),
    updateProduct: (id, payload) => s(patch(`${base}/products/${id}`, payload)),
    deleteProduct: (id) => s(del(`${base}/products/${id}`)),
    adjustStock: (id, delta) => s(post(`${base}/products/${id}/stock-adjust`, { delta })),
    duplicateProduct: (id) => s(post(`${base}/products/${id}/duplicate`, {})),
    addVariant: (id, label) => s(post(`${base}/products/${id}/variants`, { label })),
    adjustVariant: (id, variantId, delta) => s(post(`${base}/products/${id}/variants/${variantId}/adjust`, { delta })),
    addBatch: (id, qty, expiryDate) => s(post(`${base}/products/${id}/batches`, { qty, expiryDate })),
    bulkImportProducts: (rows) => post(`${base}/products/bulk-import`, { rows }),
    addCategory: (name) => s(post(`${base}/categories`, { name })),
    renameCategory: (name, novo) => s(patch(`${base}/categories/${encodeURIComponent(name)}`, { name: novo })),
    removeCategory: (name) => s(del(`${base}/categories/${encodeURIComponent(name)}`)),
    auditEntidade: (type, id) => get(`${base}/audit-entidade?type=${encodeURIComponent(type)}&id=${encodeURIComponent(id)}`).then((d) => d.movimentos),
    priceHistory: (productId) => get(`${base}/products/${productId}/price-history`).then((d) => d.history),
    searchImages: (q) => get(`${base}/image-search?q=${encodeURIComponent(q)}`).then((d) => d.results || []),

    createClient: (payload) => s(post(`${base}/clients`, payload)),
    updateClient: (id, payload) => s(patch(`${base}/clients/${id}`, payload)),
    deleteClient: (id) => s(del(`${base}/clients/${id}`)),
    payDebt: (id, debtId) => s(post(`${base}/clients/${id}/pay-debt`, { debtId })),
    payPartial: (id, valor) => s(post(`${base}/clients/${id}/pay-partial`, { valor })),

    createSupplier: (payload) => s(post(`${base}/suppliers`, payload)),
    updateSupplier: (id, payload) => s(patch(`${base}/suppliers/${id}`, payload)),
    deleteSupplier: (id) => s(del(`${base}/suppliers/${id}`)),
    registerPurchase: (payload) => s(post(`${base}/purchases`, payload)),

    addTable: (label) => s(post(`${base}/tables`, { label })),
    renameTable: (id, label) => s(patch(`${base}/tables/${id}`, { label })),
    removeTable: (id) => s(del(`${base}/tables/${id}`)),
    openComanda: (tableId) => s(post(`${base}/tables/${tableId}/comanda/open`)),
    setComandaItems: (tableId, items) => s(put(`${base}/tables/${tableId}/comanda/items`, { items })),
    cancelComanda: (tableId) => s(del(`${base}/tables/${tableId}/comanda`)),

    createEmployee: (payload) => s(post(`${base}/employees`, payload)),
    updateEmployee: (id, payload) => s(patch(`${base}/employees/${id}`, payload)),
    deleteEmployee: (id) => s(del(`${base}/employees/${id}`)),
    toggleEmployeeActive: (id) => s(post(`${base}/employees/${id}/toggle-active`)),
    updateEmployeePermissions: (id, permissions) => s(patch(`${base}/employees/${id}/permissions`, { permissions })),

    openShift: (openingCash) => s(post(`${base}/shifts/open`, { openingCash })),
    closeShift: (closingCash) => s(post(`${base}/shifts/close`, { closingCash })),
    registerQuebra: (payload) => s(post(`${base}/quebras`, payload)),
    registerMovimento: (payload) => s(post(`${base}/movimentos`, payload)),
    payShortage: (shortageId) => s(post(`${base}/shortages/${shortageId}/pay`, {})),

    finalizeSale: (payload) => post(`${base}/sales`, payload),
    voidSale: (id, reason) => s(post(`${base}/sales/${id}/void`, { reason })),
    emailReceipt: (id, email) => post(`${base}/sales/${id}/email-receipt`, { email }),
    parkSale: (cart) => s(post(`${base}/parked`, { cart })),
    resumeSale: (id) => s(del(`${base}/parked/${id}`)),
    createQuotation: (payload) => s(post(`${base}/quotations`, payload)),
    deleteQuotation: (id) => s(del(`${base}/quotations/${id}`)),

    patchConfig: (payload) => s(patch(`${base}/config`, payload)),
    patchLoyalty: (payload) => s(patch(`${base}/loyalty`, payload)),
    patchTheme: (payload) => s(patch(`${base}/theme`, payload)),
    completeOnboarding: () => s(post(`${base}/onboarding-done`, {})),
    downloadBackup: () => get(`${base}/backup`),
    redeemLoyalty: (clientId, points) => s(post(`${base}/loyalty/redeem`, { clientId, points })),

    assistantChat: (history) => post(`${base}/assistant/chat`, { history }).then((d) => d.reply),

    getPayroll: (ano, mes) => get(`${base}/payroll?ano=${ano}${mes ? "&mes=" + mes : ""}`).then((d) => d.payroll),
    createPayroll: (payload) => post(`${base}/payroll`, payload).then((d) => d.payroll),
    markPayrollPaid: (id) => patch(`${base}/payroll/${id}/pay`, {}),
    deletePayroll: (id) => del(`${base}/payroll/${id}`),

    getBilling: () => get(`${base}/billing`),
    submitPayment: (payload) => post(`${base}/billing/submit`, payload),
    submitProof: (payload) => post(`${base}/billing/proof`, payload),

    // Contas de pagamento personalizadas
    getPaymentAccounts: () => get(`${base}/payment-accounts`).then((d) => d.accounts),
    createPaymentAccount: (payload) => post(`${base}/payment-accounts`, payload),
    updatePaymentAccount: (id, payload) => patch(`${base}/payment-accounts/${id}`, payload),
    deletePaymentAccount: (id) => del(`${base}/payment-accounts/${id}`),

    transferStock: (payload) => s(post(`${base}/transfer-stock`, payload)),

    // Lotes de stock
    createLote: (payload) => s(post(`${base}/lotes`, payload)),
    createLotesBulk: (payload) => s(post(`${base}/lotes/bulk`, payload)),
    loteEntrada: (id, qty, descricao) => s(post(`${base}/lotes/${id}/entrada`, { qty, descricao })),
    updateLote: (id, payload) => s(patch(`${base}/lotes/${id}`, payload)),
    loteQuebra: (id, qty, motivo) => s(post(`${base}/lotes/${id}/quebra`, { qty, motivo })),
    deleteLote: (id) => s(del(`${base}/lotes/${id}`)),
    loteHistorico: (id) => get(`${base}/lotes/${id}/historico`).then((d) => d.movimentos),

    // Armazéns
    createWarehouse: (payload) => s(post(`${base}/warehouses`, payload)),
    updateWarehouse: (id, payload) => s(put(`${base}/warehouses/${id}`, payload)),
    deleteWarehouse: (id) => s(del(`${base}/warehouses/${id}`)),
    warehouseTransfer: (payload) => s(post(`${base}/warehouses/transfer`, payload)),
    warehouseTransfers: () => get(`${base}/warehouses/transfers`).then((d) => d.transfers),

    addConta: (payload) => s(post(`${base}/contas-pagar`, payload)),
    deleteConta: (id) => s(del(`${base}/contas-pagar/${id}`)),
    pagarConta: (id) => s(post(`${base}/contas-pagar/${id}/pagar`)),

    uploadImage: async (file) => {
      const form = new FormData();
      form.append("file", file);
      const doFetch = () => fetch(`${API_URL}${base}/upload`, { method: "POST", headers: { Authorization: `Bearer ${getToken()}` }, body: form });
      let resp = await doFetch();
      if (resp.status === 401 && (await tryRefresh()) === true) resp = await doFetch();
      if (!resp.ok) throw new ApiError((await resp.json().catch(() => ({}))).error || "Erro no upload", resp.status);
      return resp.json();
    },
  };
}

// API pública (sem autenticação) — página de atendimento de cada loja.
export const publicApi = {
  getInfo: (slug) => get(`/api/public/${slug}/info`),
  chat: (slug, history) => post(`/api/public/${slug}/assistant/chat`, { history }).then((d) => d.reply),
};

export { ApiError };
