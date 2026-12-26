import { verifyToken } from "./jwt.js";
import { query } from "../db.js";

// Extrai e valida o token Bearer, define req.auth = { type: 'super' } ou
// { type: 'employee', businessId, employeeId, role }
export function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Sessão em falta." });
  try {
    req.auth = verifyToken(token);
    next();
  } catch (err) {
    return res.status(401).json({ error: "Sessão inválida ou expirada." });
  }
}

export function requireSuperAdmin(req, res, next) {
  if (!req.auth || req.auth.type !== "super") return res.status(403).json({ error: "Apenas o super-admin pode fazer isto." });
  next();
}

// Garante que o :businessId do URL corresponde ao negócio do token (ou que é super-admin)
export function requireBusiness(req, res, next) {
  if (req.auth?.type === "super") return next();
  if (req.auth?.type !== "employee") {
    return res.status(403).json({ error: "Sem acesso a este negócio." });
  }
  // Aceita o negócio do token ou qualquer filial do mesmo grupo (só o dono tem grupo).
  const allowed = req.auth.groupBusinessIds && req.auth.groupBusinessIds.length ? req.auth.groupBusinessIds : [req.auth.businessId];
  if (!allowed.includes(req.params.businessId)) {
    return res.status(403).json({ error: "Sem acesso a este negócio." });
  }
  next();
}

// Bloqueia o negócio quando a assinatura está suspensa (devolve 402 para o
// frontend mostrar o ecrã "conta suspensa"). O super-admin nunca é bloqueado.
export async function requireActiveSubscription(req, res, next) {
  // Este middleware corre ANTES do requireAuth dos routers, logo req.auth ainda
  // não existe: descodifica aqui o token para o super-admin nunca ser bloqueado.
  let auth = req.auth;
  if (!auth) {
    const h = req.headers.authorization || "";
    if (h.startsWith("Bearer ")) {
      try { auth = verifyToken(h.slice(7)); } catch { /* token inválido: o requireAuth do router trata */ }
    }
  }
  if (auth?.type === "super") return next();
  try {
    const biz = (await query("SELECT subscription_status, active FROM businesses WHERE id = $1", [req.params.businessId])).rows[0];
    if (biz && biz.active === false) {
      return res.status(403).json({ error: "Este negócio está desactivado." });
    }
    if (biz && biz.subscription_status === "suspenso") {
      return res.status(402).json({ error: "Conta suspensa por falta de pagamento da mensalidade.", suspended: true });
    }
  } catch (e) {
    // em caso de erro de leitura, não bloqueia (evita derrubar o sistema por causa do billing)
  }
  next();
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (req.auth?.type === "super") return next();
    if (req.auth?.type !== "employee" || !roles.includes(req.auth.role)) {
      return res.status(403).json({ error: "Sem permissão para esta acção." });
    }
    next();
  };
}

export const ROLE_LABELS = { dono: "Administrador", gerente: "Gerente", caixa: "Operador de Caixa", cozinha: "Cozinha / Bar" };
export const canSeeFinance = (role) => role === "dono" || role === "gerente";
export const canDiscount = (role) => role === "dono" || role === "gerente";
export const canVoid = (role) => role === "dono" || role === "gerente";
export const canManageTeam = (role) => role === "dono";
