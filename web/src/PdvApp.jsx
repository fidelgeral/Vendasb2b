import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BG, INK, TEAL, MUTED, BORDER, CARD, GREEN, BRICK, SOFTGOLD, GRADIENT, toggleDarkMode, isDarkMode } from "./lib/theme.js";
import { BRAND_NAME, BRAND_TAGLINE } from "./lib/theme.js";
import { BRAND_LOGO } from "./lib/logo.js";
import { businessApi, auth, getSession, ApiError } from "./lib/api.js";
import { enqueueSale, listPending, removePending, countPending, localSaleId } from "./lib/offlineQueue.js";
import { applyOfflineSale } from "./lib/offlineSale.js";
import { loadCachedStore, saveCachedStore } from "./lib/storeCache.js";
import { isLowStock, getStock, nearExpiry } from "./lib/utils.js";
import { getActivePaymentMethods } from "./lib/payments.jsx";
import { imprimirReciboTermico } from "./lib/print.js";
import { temPermissao } from "./lib/permissions.js";
import HelpAssistant from "./components/HelpAssistant.jsx";
import BillingPanel from "./components/BillingPanel.jsx";
import { NotificationBell } from "./components/Shared.jsx";
import SwitchUserModal from "./auth/SwitchUserModal.jsx";
import {
  ShoppingCart, LayoutGrid, Banknote, Package, Boxes, Users, Truck, UserCog, Scale, Settings,
  ChevronLeft, Lock, LogOut, CheckCircle2, BarChart3, Layers,
} from "./lib/icons.jsx";

import DashboardTab from "./tabs/DashboardTab.jsx";
import VenderTab from "./tabs/VenderTab.jsx";
import MesasTab from "./tabs/MesasTab.jsx";
import CaixaTab from "./tabs/CaixaTab.jsx";
import ProdutosTab from "./tabs/ProdutosTab.jsx";
import EstoqueTab from "./tabs/EstoqueTab.jsx";
import ClientesTab from "./tabs/ClientesTab.jsx";
import ComprasTab from "./tabs/ComprasTab.jsx";
import EquipaTab from "./tabs/EquipaTab.jsx";
import BalancoTab from "./tabs/BalancoTab.jsx";
import ConfigTab from "./tabs/ConfigTab.jsx";
import OutrosServicosTab from "./tabs/OutrosServicosTab.jsx";
import OnboardingWizard from "./components/OnboardingWizard.jsx";

export default function PdvApp({ businessId, isSuperAdmin, onExitBusiness, onLoggedOut, filiais, activeBusinessId, onSwitchFilial }) {
  // Arranque instantâneo: começa com o último estado guardado no aparelho (se
  // existir) e só mostra "a carregar" quando não há nada em cache.
  const [store, setStore] = useState(() => loadCachedStore(businessId));
  const [loading, setLoading] = useState(() => !loadCachedStore(businessId));
  const [refreshing, setRefreshing] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [tab, setTab] = useState("dashboard");
  const [toast, setToast] = useState(null);
  const [showUserSwitch, setShowUserSwitch] = useState(false);
  const [suspended, setSuspended] = useState(false);
  const finalizingRef = useRef(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [isOnline, setIsOnline] = useState(typeof navigator === "undefined" ? true : navigator.onLine);

  const api = useMemo(() => businessApi(businessId), [businessId]);
  const session = getSession();

  const load = useCallback(() => {
    setRefreshing(true);
    api
      .getStore()
      .then((s) => {
        setStore(s);
        saveCachedStore(businessId, s);
        setSaveError("");
        setSuspended(false);
      })
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401) {
          onLoggedOut();
          return;
        }
        if (e instanceof ApiError && e.status === 402) {
          setSuspended(true);
          return;
        }
        // Se já mostramos dados da cache, não assustar o utilizador com erro —
        // só marcamos "offline"; o indicador do cabeçalho trata do resto.
        setSaveError("Sem ligação — não foi possível carregar os dados. Verifique a sua internet e tente novamente.");
      })
      .finally(() => {
        setLoading(false);
        setRefreshing(false);
      });
  }, [businessId]);

  useEffect(() => {
    load();
  }, [load]);

  // Mantém a cache local fresca após cada acção, para a próxima abertura ser
  // instantânea. Adiado ~400 ms para nunca bloquear o clique/navegação (a
  // serialização do estado não acontece durante a interação).
  useEffect(() => {
    if (!store || suspended) return undefined;
    const id = setTimeout(() => saveCachedStore(businessId, store), 400);
    return () => clearTimeout(id);
  }, [store, businessId, suspended]);

  const toastTimerRef = useRef(null);
  const showToast = useCallback((msg, tone = "ok") => {
    setToast({ msg, tone });
    clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 2400);
  }, []);

  // Falhas de API não tratadas (400/403/409...) passam a mostrar aviso em vez de falharem em silêncio
  useEffect(() => {
    const h = (e) => {
      if (e.reason instanceof ApiError && e.reason.status !== 401 && e.reason.status !== 402) {
        e.preventDefault();
        showToast(e.reason.message || "Operação falhou", "warn");
      }
    };
    window.addEventListener("unhandledrejection", h);
    return () => window.removeEventListener("unhandledrejection", h);
  }, [showToast]);

  const refreshPending = useCallback(() => {
    countPending(businessId).then(setPendingCount).catch(() => {});
  }, [businessId]);

  // Reenvia ao servidor as vendas feitas offline. O servidor atribui o número
  // real do documento, por isso não há duplicados. Corre uma de cada vez.
  const syncingRef = useRef(false);
  const syncPending = useCallback(async () => {
    if (syncingRef.current) return;
    syncingRef.current = true;
    try {
      const sales = await listPending(businessId);
      if (!sales.length) return;
      const client = businessApi(businessId);
      let enviados = 0;
      let descartadas = 0;
      for (const item of sales) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await client.finalizeSale(item.payload);
          // eslint-disable-next-line no-await-in-loop
          await removePending(item.localId);
          enviados += 1;
        } catch (e) {
          if (e instanceof ApiError && [400, 403, 404, 422].includes(e.status)) {
            // Erro permanente (ex.: dados inválidos): não adianta repetir — descarta.
            // 409 (ex.: caixa fechado) NÃO descarta: a venda fica na fila até o caixa abrir.
            // eslint-disable-next-line no-await-in-loop
            await removePending(item.localId);
            descartadas += 1;
          } else {
            // Erro de rede ou servidor: pára e tenta de novo mais tarde.
            break;
          }
        }
      }
      if (descartadas > 0) {
        showToast(descartadas + (descartadas === 1 ? " venda offline foi rejeitada pelo servidor e descartada" : " vendas offline foram rejeitadas pelo servidor e descartadas"), "warn");
      }
      if (enviados > 0) {
        showToast(enviados + (enviados === 1 ? " venda sincronizada" : " vendas sincronizadas"));
        load();
      }
    } finally {
      syncingRef.current = false;
      refreshPending();
    }
  }, [businessId, load, showToast, refreshPending]);

  useEffect(() => {
    refreshPending();
  }, [refreshPending]);

  // Liga/desliga: actualiza o indicador e sincroniza quando a internet volta.
  useEffect(() => {
    const goOnline = () => {
      setIsOnline(true);
      syncPending();
    };
    const goOffline = () => setIsOnline(false);
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    if (navigator.onLine) syncPending();
    // Rede de segurança: tenta sincronizar a cada 60s caso haja vendas presas.
    const timer = setInterval(() => {
      if (navigator.onLine) syncPending();
    }, 60000);
    return () => {
      window.removeEventListener("online", goOnline);
      window.removeEventListener("offline", goOffline);
      clearInterval(timer);
    };
  }, [syncPending]);

  // Auto-refresh a cada 30s para dashboard em tempo real
  useEffect(() => {
    const id = setInterval(() => { if (navigator.onLine) load(); }, suspended ? 60000 : 30000);
    return () => clearInterval(id);
  }, [load, suspended]);

  // Notificações push do browser (stock baixo, lotes a vencer)
  const prevAlertCountRef = useRef(null);
  useEffect(() => {
    if (!store) return;
    const alertCount = store.products.filter((p) => isLowStock(p, store.products)).length
      + store.products.filter((p) => nearExpiry(p).length > 0).length;
    if (prevAlertCountRef.current !== null && alertCount > prevAlertCountRef.current) {
      if ("Notification" in window && Notification.permission === "granted") {
        const novos = alertCount - prevAlertCountRef.current;
        // No Chrome/Android `new Notification()` lança "Illegal constructor"; dentro
        // de um useEffect isso derrubava a app inteira (ecrã em branco).
        try {
          new Notification("VENDASB2B — Alerta", { body: `${novos} novo(s) alerta(s) de stock/validade`, icon: "/icon-192.png" });
        } catch {
          /* notificações indisponíveis neste aparelho: ignora */
        }
      }
    }
    prevAlertCountRef.current = alertCount;
  }, [store]);

  // Pedir permissão de notificações uma vez
  useEffect(() => {
    if ("Notification" in window && Notification.permission === "default") {
      Notification.requestPermission();
    }
  }, []);

  // Atalhos de teclado globais
  useEffect(() => {
    const handler = (e) => {
      if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.isContentEditable) return;
      const key = e.key;
      // No ecrã Vender, F2 (finalizar), F3 (pesquisar) e Esc (limpar) são do VenderTab.
      if (tab === "vender" && (key === "F2" || key === "F3" || key === "Escape")) return;
      if (key === "F1") { e.preventDefault(); setTab("vender"); }
      else if (key === "F2") { e.preventDefault(); setTab("produtos"); }
      else if (key === "F3") { e.preventDefault(); setTab("clientes"); }
      else if (key === "F4") { e.preventDefault(); setTab("caixa"); }
      else if (key === "F5") { e.preventDefault(); load(); }
      else if (key === "F6") { e.preventDefault(); setTab("estoque"); }
      else if (key === "F7") { e.preventDefault(); setTab("balanco"); }
      else if (key === "F8") { e.preventDefault(); setTab("dashboard"); }
      else if (key === "Escape") { e.preventDefault(); setTab("vender"); }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [load, tab]);

  // Aba actual sem permissão (atalho F-key / troca de utilizador): volta a uma aba válida.
  // (Hook antes dos returns antecipados; ids preenchidos mais abaixo a cada render.)
  const tabIdsRef = useRef([]);
  useEffect(() => {
    const ids = tabIdsRef.current;
    if (ids.length && !ids.includes(tab)) setTab(ids[0]);
  });

  if (suspended) {
    return (
      <div style={{ background: BG, color: INK, fontFamily: "system-ui, sans-serif" }} className="min-h-screen p-5">
        <div className="max-w-xl mx-auto space-y-4 pt-6">
          <div style={{ background: "#FEE2E2", borderColor: "#FCA5A5" }} className="border rounded-xl p-4">
            <div className="text-lg font-bold" style={{ color: BRICK }}>Conta suspensa</div>
            <div className="text-sm mt-1" style={{ color: INK }}>
              A assinatura do VENDASB2B está suspensa por falta de pagamento da mensalidade. Regularize o pagamento abaixo para reactivar o sistema.
            </div>
          </div>
          <BillingPanel api={api} canSubmit={session?.role === "dono" || isSuperAdmin} />
          <button
            onClick={() => {
              auth.logout();
              onLoggedOut();
            }}
            style={{ borderColor: BORDER, color: MUTED }}
            className="border rounded-lg px-3 py-1.5 text-xs font-medium"
          >
            Terminar sessão
          </button>
        </div>
      </div>
    );
  }

  if (loading || !store) {
    return (
      <div style={{ background: "linear-gradient(135deg, #f6f8fb 0%, #eef2f7 100%)", color: INK }} className="fixed inset-0 flex flex-col items-center justify-center gap-7 p-10 text-center">
        <img src="/vb-logo.jpg" alt="VENDASB2B" style={{ width: "min(72vw, 380px)", height: "auto", filter: "drop-shadow(0 8px 24px rgba(30,91,168,0.12))" }} />
        {saveError ? (
          <div className="text-sm" style={{ color: BRICK, maxWidth: 420 }}>{saveError}</div>
        ) : (
          <>
            <div style={{ width: 34, height: 34, border: "3px solid rgba(31,142,142,0.25)", borderTopColor: "#1f8e8e", borderRadius: "50%", animation: "vbspin 0.8s linear infinite" }} />
            <div className="text-sm" style={{ color: MUTED }}>A carregar o sistema…</div>
          </>
        )}
        <style>{"@keyframes vbspin{to{transform:rotate(360deg)}}"}</style>
      </div>
    );
  }

  const role = isSuperAdmin ? "dono" : session?.role || "dono";
  const employeeName = isSuperAdmin ? "Super-admin" : session?.employeeName || "";
  // Funcionário com sessão iniciada e a sua função de verificar permissões.
  const currentEmployee = store.employees.find((e) => e.id === session?.employeeId);
  const me = currentEmployee || { role, permissions: {} };
  const can = (perm) => isSuperAdmin || temPermissao(me, perm);
  const canSeeFinance = can("verBalanco");
  const canDiscount = role === "dono" || role === "gerente";
  const canVoid = can("quebras");
  const canManageTeam = can("gerirEquipa");

  const modules = store.config.modules;
  const shiftOpen = !!store.currentShiftId;
  const currentShift = store.shifts.find((s) => s.id === store.currentShiftId);
  const paymentMethods = getActivePaymentMethods(store.config, store.paymentAccounts || []);

  const tabDefs = [
    { id: "dashboard", label: "Dashboard", icon: BarChart3, show: true },
    { id: "vender", label: "Vender", icon: ShoppingCart, show: true },
    { id: "mesas", label: "Mesas", icon: LayoutGrid, show: modules.restaurante || modules.bar },
    { id: "caixa", label: "Caixa", icon: Banknote, show: true },
    { id: "produtos", label: "Produtos", icon: Package, show: true },
    { id: "estoque", label: "Estoque", icon: Boxes, show: true },
    { id: "clientes", label: "Clientes", icon: Users, show: true },
    { id: "compras", label: "Compras", icon: Truck, show: true },
    { id: "equipa", label: "Equipa", icon: UserCog, show: can("gerirEquipa") },
    { id: "balanco", label: "Balanço", icon: Scale, show: can("verBalanco") },
    { id: "servicos", label: "Outros Serviços", icon: Layers, show: true },
    { id: "config", label: "Config", icon: Settings, show: can("gerirConfig") },
  ].filter((t) => t.show);
  const ver = (id) => tab === id && tabDefs.some((t) => t.id === id);

  // Aba actual sem permissão (atalho F-key / troca de utilizador): volta a uma aba válida.
  tabIdsRef.current = tabDefs.map((t) => t.id);

  const alerts = [
    ...store.products.filter((p) => isLowStock(p, store.products)).map((p) => ({ text: `${p.name} — stock baixo (${getStock(p, store.products)})`, color: BRICK, tab: "estoque" })),
    ...store.products.filter((p) => nearExpiry(p).length > 0).map((p) => ({ text: `${p.name} — lote a vencer em breve`, color: "#F59E0B", tab: "estoque" })),
    ...store.clients
      .filter((c) => c.creditLimit > 0 && c.debts.reduce((s, d) => s + d.amount, 0) > c.creditLimit)
      .map((c) => ({ text: `${c.name} passou o limite de dívida`, color: BRICK, tab: "clientes" })),
    ...(store.cashShortages || [])
      .filter((s) => !s.paid)
      .map((s) => ({ text: `Quebra de caixa: ${s.employeeName} — ${s.shortage.toFixed(2)} MT por pagar`, color: BRICK, tab: "caixa" })),
  ];

  const openShift = async (openingCash) => {
    try {
      setStore(await api.openShift(openingCash));
      showToast("Caixa aberto");
    } catch (e) {
      showToast(e.message, "warn");
    }
  };
  const closeShift = async (closingCash) => {
    try {
      const newStore = await api.closeShift(closingCash);
      setStore(newStore);
      return newStore;
    } catch (e) {
      showToast(e.message, "warn");
      return null;
    }
  };
  const payShortage = async (shortageId) => {
    try {
      setStore(await api.payShortage(shortageId));
      showToast("Pagamento registado com sucesso");
    } catch (e) {
      showToast(e.message, "warn");
    }
  };
  const registerQuebra = async (payload) => {
    try {
      setStore(await api.registerQuebra(payload));
      showToast("Quebra registada");
    } catch (e) {
      showToast(e.message, "warn");
    }
  };
  const registerMovimento = async (payload) => {
    try {
      setStore(await api.registerMovimento(payload));
      showToast(payload.type === "entrada" ? "Entrada registada" : "Saída registada");
    } catch (e) {
      showToast(e.message, "warn");
    }
  };
  const finalizeSale = async (payload) => {
    // Evita venda duplicada por duplo clique / F2 repetido enquanto o pedido decorre.
    if (finalizingRef.current) return;
    finalizingRef.current = true;
    try {
      return await finalizeSaleInner(payload);
    } finally {
      finalizingRef.current = false;
    }
  };
  const finalizeSaleInner = async (payload) => {
    // ID único por venda: torna o registo idempotente. Se o reenvio (offline ou
    // por resposta perdida) chegar duas vezes, o servidor não duplica a venda.
    const withId = payload.clientSaleId ? payload : { ...payload, clientSaleId: localSaleId() };
    try {
      const res = await api.finalizeSale(withId);
      setStore(res.store);
      showToast("Venda " + (res.sale?.numero ?? "") + " registada");
      if (res.store.config.impressao?.imprimirAoFinalizar && res.sale) {
        imprimirReciboTermico(res.sale, res.store, res.store.clients);
      }
      return res.sale;
    } catch (e) {
      // Sem ligação ao servidor (status 0): guarda a venda e reenvia quando a
      // internet voltar. A venda aparece já no ecrã (número "Offline").
      if (e instanceof ApiError && e.status === 0) {
        const entry = await enqueueSale({ businessId, payload: withId, employeeName });
        if (!entry) {
          showToast("Sem internet e não foi possível guardar a venda localmente", "warn");
          return;
        }
        setStore((s) => applyOfflineSale(s, withId, { localId: entry?.localId, employeeName }));
        refreshPending();
        showToast("Sem internet — venda guardada para sincronizar", "warn");
        return { numero: "Offline", _offline: true };
      }
      showToast(e.message, "warn");
    }
  };
  const voidSale = async (saleId, reason) => {
    try {
      setStore(await api.voidSale(saleId, reason));
      showToast("Venda cancelada e stock devolvido", "warn");
    } catch (e) {
      showToast(e.message, "warn");
    }
  };

  const logout = () => {
    auth.logout();
    onLoggedOut();
  };

  return (
    <div
      style={{ background: BG, color: INK, fontFamily: "system-ui, sans-serif" }}
      className="w-full min-h-screen overflow-hidden flex flex-col relative"
    >
      <div style={{ background: GRADIENT, color: "#fff" }} className="flex items-center justify-between px-4 py-3.5 gap-2 flex-wrap shadow-md">
        <div className="flex items-center gap-3 min-w-0">
          <div style={{ background: "#fff" }} className="rounded-xl p-1.5 shrink-0 shadow">
            <img src={BRAND_LOGO} alt={BRAND_NAME} style={{ height: 30 }} className="block" />
          </div>
          <div className="min-w-0">
            <div className="text-[11px] tracking-wide opacity-80 truncate">{BRAND_NAME} · {BRAND_TAGLINE}</div>
            {filiais ? (
              <div className="flex items-center gap-2">
                <select
                  value={activeBusinessId}
                  onChange={(e) => onSwitchFilial(e.target.value)}
                  className="text-lg font-bold leading-tight bg-transparent outline-none cursor-pointer"
                  style={{ color: "#fff" }}
                  title="Trocar de filial"
                >
                  {filiais.map((f) => (
                    <option key={f.id} value={f.id} style={{ color: "#0F172A" }}>
                      {f.name}
                    </option>
                  ))}
                </select>
                <span style={{ background: "rgba(124,58,237,0.5)" }} className="text-[10px] px-1.5 py-0.5 rounded-full font-medium whitespace-nowrap">
                  {filiais.length} lojas
                </span>
              </div>
            ) : (
              <div className="text-xl font-bold leading-tight truncate">{store.config.businessName}</div>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {refreshing && store && (
            <span style={{ background: "rgba(255,255,255,0.15)" }} className="text-xs px-2.5 py-1.5 rounded-lg font-medium opacity-80">
              a atualizar…
            </span>
          )}
          {(!isOnline || saveError) && (
            <span style={{ background: "rgba(239,68,68,0.45)" }} className="text-xs px-2.5 py-1.5 rounded-lg font-medium">
              Offline
            </span>
          )}
          {pendingCount > 0 && (
            <button
              onClick={syncPending}
              style={{ background: "rgba(245,158,11,0.55)" }}
              className="text-xs px-2.5 py-1.5 rounded-lg font-medium"
              title="Vendas feitas offline, ainda por enviar ao servidor. Toque para tentar sincronizar agora."
            >
              ⟳ {pendingCount} por sincronizar
            </button>
          )}
          {isSuperAdmin && (
            <button onClick={onExitBusiness} style={{ background: "rgba(255,255,255,0.15)" }} className="text-xs px-2.5 py-1.5 rounded-lg flex items-center gap-1">
              <ChevronLeft size={12} /> Contas
            </button>
          )}
          <button onClick={() => { toggleDarkMode(); showToast(isDarkMode() ? "Modo escuro activado" : "Modo claro activado"); }} style={{ background: "rgba(255,255,255,0.15)" }} className="p-2 rounded-lg text-white text-xs" title="Alternar modo escuro">
            {isDarkMode() ? "☀️" : "🌙"}
          </button>
          <NotificationBell alerts={alerts} onGo={(t) => setTab(t)} />
          <button
            onClick={() => setTab("caixa")}
            style={{ background: shiftOpen ? "rgba(16,185,129,0.45)" : "rgba(239,68,68,0.45)" }}
            className="flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg font-medium"
          >
            <span style={{ background: shiftOpen ? GREEN : BRICK }} className="w-2 h-2 rounded-full" />
            {shiftOpen ? "Caixa aberto" : "Caixa fechado"}
          </button>
          {!isSuperAdmin && (
            <button
              onClick={() => setShowUserSwitch(true)}
              style={{ background: "rgba(255,255,255,0.15)" }}
              className="text-xs px-2.5 py-1.5 rounded-lg flex items-center gap-1"
            >
              <Lock size={12} /> {employeeName}
            </button>
          )}
          <button onClick={logout} style={{ background: "rgba(255,255,255,0.15)" }} className="p-1.5 rounded-lg">
            <LogOut size={14} />
          </button>
        </div>
      </div>

      <div style={{ borderBottom: `1px solid ${BORDER}`, background: CARD }} className="flex gap-1 overflow-x-auto px-3 py-2 shadow-sm">
        {tabDefs.map((t) => {
          const Icon = t.icon;
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              style={{ color: active ? "#fff" : MUTED, background: active ? GRADIENT : "transparent", boxShadow: active ? "0 4px 12px rgba(79,70,229,0.3)" : "none" }}
              className="flex items-center gap-1.5 px-3.5 py-2 rounded-full text-sm font-semibold whitespace-nowrap hover:bg-indigo-50"
            >
              <Icon size={15} />
              {t.label}
            </button>
          );
        })}
      </div>

      <div className="flex-1 p-4 md:p-6">
        {tab === "dashboard" && <DashboardTab store={store} shiftOpen={shiftOpen} currentShift={currentShift} />}
        {!shiftOpen && tab === "vender" && (
          <div style={{ background: SOFTGOLD, borderColor: "#F59E0B" }} className="border rounded-lg p-4 text-sm mb-4">
            O caixa está fechado. Abra o caixa na aba Caixa para começar a registar vendas.
          </div>
        )}
        {tab === "vender" && (
          <VenderTab
            store={store}
            setStore={setStore}
            api={api}
            finalizeSale={finalizeSale}
            voidSale={voidSale}
            shiftOpen={shiftOpen}
            canDiscount={canDiscount}
            canVoid={canVoid}
            showToast={showToast}
            paymentMethods={paymentMethods}
            restauranteAtivo={modules.restaurante || modules.bar}
          />
        )}
        {ver("mesas") && (
          <MesasTab
            store={store}
            setStore={setStore}
            api={api}
            finalizeSale={finalizeSale}
            shiftOpen={shiftOpen}
            canDiscount={canDiscount}
            showToast={showToast}
            paymentMethods={paymentMethods}
          />
        )}
        {tab === "caixa" && (
          <CaixaTab
            podeVerEsperado={canSeeFinance}
            store={store}
            shiftOpen={shiftOpen}
            currentShift={currentShift}
            openShift={openShift}
            closeShift={closeShift}
            registerQuebra={registerQuebra}
            registerMovimento={registerMovimento}
            voidSale={voidSale}
            canVoid={canVoid}
            payShortage={payShortage}
            api={api}
            onGoTab={setTab}
          />
        )}
        {tab === "produtos" && <ProdutosTab store={store} setStore={setStore} api={api} modules={modules} can={can} onGoEstoque={() => setTab("estoque")} />}
        {tab === "estoque" && (
          <EstoqueTab store={store} setStore={setStore} api={api} showToast={showToast} registerQuebra={registerQuebra} can={can} onGoCompras={() => setTab("compras")} filiaisProp={filiais} />
        )}
        {tab === "clientes" && <ClientesTab store={store} setStore={setStore} api={api} can={can} />}
        {tab === "compras" && <ComprasTab store={store} setStore={setStore} api={api} />}
        {ver("equipa") && <EquipaTab store={store} setStore={setStore} api={api} />}
        {ver("balanco") && <BalancoTab store={store} api={api} />}
        {tab === "servicos" && <OutrosServicosTab store={store} setStore={setStore} api={api} showToast={showToast} canPay={session?.role === "dono" || isSuperAdmin} />}
        {ver("config") && <ConfigTab store={store} setStore={setStore} api={api} />}
      </div>

      {saveError && (
        <div style={{ background: "#FEE2E2", color: BRICK }} className="text-xs px-4 py-2">
          {saveError}
        </div>
      )}
      {toast && (
        <div
          style={{ background: toast.tone === "warn" ? BRICK : TEAL, color: "#fff" }}
          className="fixed bottom-4 left-1/2 -translate-x-1/2 px-4 py-2 rounded-lg shadow-lg text-sm flex items-center gap-2 z-50"
        >
          <CheckCircle2 size={15} />
          {toast.msg}
        </div>
      )}

      <HelpAssistant api={api} />

      {!store.onboardingDone && (role === "dono" || isSuperAdmin) && (
        <OnboardingWizard onComplete={async () => {
          try { setStore(await api.completeOnboarding()); } catch (e) { showToast(e.message, "warn"); }
        }} />
      )}

      {showUserSwitch && (
        <SwitchUserModal
          businessId={businessId}
          onSwitched={() => {
            setShowUserSwitch(false);
            load();
          }}
          onClose={() => setShowUserSwitch(false)}
        />
      )}
    </div>
  );
}
