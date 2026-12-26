import express from "express";
import "express-async-errors";
import cors from "cors";
import compression from "compression";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import "dotenv/config";

import { authRouter } from "./routes/auth.js";
import { businessesRouter } from "./routes/businesses.js";
import { storeRouter } from "./routes/store.js";
import { productsRouter } from "./routes/products.js";
import { clientsRouter } from "./routes/clients.js";
import { suppliersRouter } from "./routes/suppliers.js";
import { tablesRouter } from "./routes/tables.js";
import { employeesRouter } from "./routes/employees.js";
import { caixaRouter } from "./routes/caixa.js";
import { salesRouter } from "./routes/sales.js";
import { configRouter } from "./routes/config.js";
import { assistantRouter, publicRouter } from "./routes/assistant.js";
import { billingRouter, superBillingRouter } from "./routes/billing.js";
import { contasRouter } from "./routes/contas.js";
import { lotesRouter } from "./routes/lotes.js";
import { warehousesRouter } from "./routes/warehouses.js";
import { quotationsRouter } from "./routes/quotations.js";
import { cronRouter } from "./routes/cron.js";
import { payrollRouter } from "./routes/payroll.js";
import { webauthnRouter } from "./routes/webauthn.js";
import { uploadRouter } from "./routes/upload.js";
import { requireActiveSubscription, requireAuth, requireSuperAdmin } from "./auth/middleware.js";
import { initSentry } from "./sentry.js";

const app = express();
// Atrás do proxy do Render: sem isto req.ip é o do proxy e os rate-limiters são partilhados por todos.
app.set("trust proxy", 1);

app.disable("x-powered-by");
// A API só devolve JSON: CSP fechada (nada pode ser carregado/embutido a partir dela).
app.use(
  helmet({
    contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"], baseUri: ["'none'"], formAction: ["'none'"] } },
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: "cross-origin" },
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
    strictTransportSecurity: { maxAge: 63072000, includeSubDomains: true, preload: true },
  })
);
app.use((req, res, next) => {
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
  // Respostas da API têm dados do negócio/utilizadores: nunca guardar em caches intermédias.
  if (req.path.startsWith("/api/")) res.setHeader("Cache-Control", "no-store");
  next();
});
app.use(compression());

const globalLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Muitas requisições. Tente novamente em breve." },
});
app.use("/api", globalLimiter);

const allowedOrigins = (process.env.CORS_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean);
if (!allowedOrigins.length && process.env.NODE_ENV === "production") {
  console.warn("[SEGURANÇA] CORS_ORIGIN não definido — a API aceita pedidos de qualquer site. Defina CORS_ORIGIN no Render.");
}
app.use(
  cors({
    origin: allowedOrigins.length ? allowedOrigins : true,
    credentials: false,
  })
);
app.use(express.json({ limit: "5mb" }));

// Health check público: só diz se está vivo (sem memória, uptime ou outros dados internos).
app.get("/api/health", (req, res) => res.json({ ok: true }));

// Detalhe técnico (versão implantada, memória) só para o super admin.
app.get("/api/super/health", requireAuth, requireSuperAdmin, (req, res) => {
  const mem = process.memoryUsage();
  res.json({
    ok: true,
    commit: (process.env.RENDER_GIT_COMMIT || "dev").slice(0, 7),
    at: new Date().toISOString(),
    uptime: Math.floor(process.uptime()),
    memory: { rss: Math.round(mem.rss / 1048576), heap: Math.round(mem.heapUsed / 1048576) },
  });
});

app.get("/api/email-diag", requireAuth, requireSuperAdmin, async (req, res) => {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM;
  if (!key) return res.json({ keySet: false, from: from || null });
  const keyHint = "••••" + key.slice(-4);
  try {
    const r = await fetch("https://api.resend.com/domains", {
      headers: { Authorization: `Bearer ${key}` },
    });
    const data = await r.json().catch(() => ({}));
    const domains = Array.isArray(data?.data) ? data.data.map((d) => ({ name: d.name, status: d.status })) : [];
    res.json({ keySet: true, keyHint, from: from || null, resendStatus: r.status, domains });
  } catch {
    res.json({ error: "Falha ao contactar o Resend.", keySet: true, keyHint, from: from || null });
  }
});

app.use("/api", authRouter);
app.use("/api", webauthnRouter);
app.use("/api/super/businesses", businessesRouter);
app.use("/api/super/billing", superBillingRouter);

// Billing da loja: fica FORA do bloqueio de assinatura, para a loja suspensa
// ainda conseguir ver os dados de pagamento e registar que pagou.
app.use("/api/businesses/:businessId", billingRouter);
// Upload de imagens também fica fora do bloqueio: o comprovativo de pagamento é uma foto.
app.use("/api/businesses/:businessId", uploadRouter);

// Salários (store.payroll) só podem sair para dono/gerente/super-admin: o store é devolvido
// por quase todas as rotas e, sem isto, qualquer operador de caixa veria os salários.
app.use("/api/businesses/:businessId", (req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body) => {
    const r = req.auth;
    const vePayroll = r && (r.type === "super" || (r.type === "employee" && (r.role === "dono" || r.role === "gerente")));
    if (!vePayroll && body && body.store && Array.isArray(body.store.payroll)) {
      body = { ...body, store: { ...body.store, payroll: [] } };
    }
    // O audit também regista valores de salários no detalhe: filtra para quem não vê payroll.
    if (!vePayroll && body && body.store && Array.isArray(body.store.audit)) {
      body = { ...body, store: { ...body.store, audit: body.store.audit.filter((a) => a.acao !== "SALARIO") } };
    }
    if (!vePayroll && body && Array.isArray(body.audit)) {
      body = { ...body, audit: body.audit.filter((a) => a.acao !== "SALARIO") };
    }
    if (!vePayroll && body && Array.isArray(body.movimentos)) {
      body = { ...body, movimentos: body.movimentos.filter((a) => a.acao !== "SALARIO") };
    }
    return json(body);
  };
  next();
});

// Bloqueio por assinatura suspensa aplica-se a todas as rotas operacionais abaixo.
app.use("/api/businesses/:businessId", requireActiveSubscription);

// :businessId vive no prefixo do mount (não em cada rota) para que já esteja
// disponível em req.params quando os middlewares requireAuth/requireBusiness
// de cada router (registados com .use(), sem path) correm.
app.use("/api/businesses/:businessId", storeRouter);
app.use("/api/businesses/:businessId", productsRouter);
app.use("/api/businesses/:businessId", lotesRouter);
app.use("/api/businesses/:businessId", warehousesRouter);
app.use("/api/businesses/:businessId", clientsRouter);
app.use("/api/businesses/:businessId", suppliersRouter);
app.use("/api/businesses/:businessId", tablesRouter);
app.use("/api/businesses/:businessId", employeesRouter);
app.use("/api/businesses/:businessId", caixaRouter);
app.use("/api/businesses/:businessId", salesRouter);
app.use("/api/businesses/:businessId", configRouter);
app.use("/api/businesses/:businessId", contasRouter);
app.use("/api/businesses/:businessId", quotationsRouter);
app.use("/api/businesses/:businessId", payrollRouter);
app.use("/api/businesses/:businessId", assistantRouter);
app.use("/api/public", publicRouter);
app.use("/api/cron", cronRouter);

app.use((req, res) => res.status(404).json({ error: "Rota não encontrada." }));

initSentry(app);

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  // 22003 = numeric overflow (ex.: preço/quantidade absurdamente grandes): é erro do cliente, não 500.
  if (err && (err.code === "22P02" || err.code === "22007" || err.code === "22008" || err.code === "22003" || err.code === "22001")) return res.status(400).json({ error: "Pedido inválido." });
  // Erros de cliente do body-parser/multer (JSON malformado, payload demasiado grande, ficheiro > limite)
  // trazem status 4xx — não devem virar 500.
  if (err && err.code === "23505") return res.status(409).json({ error: "Já existe um registo com estes dados." });
  const st = err && (err.status || err.statusCode);
  if (st === 413 || err?.code === "LIMIT_FILE_SIZE") return res.status(413).json({ error: "Pedido ou ficheiro demasiado grande." });
  if (Number.isInteger(st) && st >= 400 && st < 500) return res.status(st).json({ error: "Pedido inválido." });
  console.error(err);
  res.status(500).json({ error: "Erro interno do servidor." });
});

const port = process.env.PORT || 4000;
app.listen(port, () => console.log(`VENDASB2B API a correr na porta ${port}`));
