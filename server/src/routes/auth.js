import { Router } from "express";
import rateLimit from "express-rate-limit";
import crypto from "crypto";
import { z } from "zod";
import { query, withTransaction } from "../db.js";
import { verifyPassword, hashPassword } from "../auth/hash.js";
import { signToken } from "../auth/jwt.js";
import { requireAuth } from "../auth/middleware.js";
import { isDisposableEmail, isValidEmailFormat, sendEmail, demoBizEmail } from "../email.js";

function generateRefreshToken() { return crypto.randomBytes(64).toString("hex"); }
const REFRESH_DAYS = 30;
const ACCESS_EXPIRES = "2h";

export const authRouter = Router();

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false });

// Bloqueio por conta: o loginLimiter é por IP, mas um atacante pode rodar IPs.
// Com 10 falhas na mesma conta em 15 min, a conta fica bloqueada até a janela passar.
const MAX_FAILS_PER_ACCOUNT = 10;
async function accountLocked(email, loginType) {
  const r = await query(
    "SELECT COUNT(*)::int AS n FROM login_attempts WHERE email = $1 AND login_type = $2 AND success = false AND created_at > now() - interval '15 minutes'",
    [email.toLowerCase(), loginType]
  );
  return r.rows[0].n >= MAX_FAILS_PER_ACCOUNT;
}
const LOCKED_MSG = { error: "Demasiadas tentativas falhadas nesta conta. Aguarde 15 minutos ou recupere a senha." };

const superLoginSchema = z.object({ email: z.string().email(), password: z.string().min(1) });

authRouter.post("/super/login", loginLimiter, async (req, res) => {
  const parsed = superLoginSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Email e senha são obrigatórios." });
  const { email, password } = parsed.data;
  if (await accountLocked(email, "super")) return res.status(429).json(LOCKED_MSG);
  const { rows } = await query("SELECT * FROM super_admins WHERE email = $1", [email.toLowerCase()]);
  const admin = rows[0];
  const ok = admin && (await verifyPassword(password, admin.password_hash));
  await query(
    "INSERT INTO login_attempts (email, success, ip, user_agent, login_type) VALUES ($1,$2,$3,$4,'super')",
    [email.toLowerCase(), !!ok, req.ip, (req.headers["user-agent"] || "").slice(0, 255)]
  );
  if (!ok) return res.status(401).json({ error: "Email ou senha incorrectos." });
  const token = signToken({ type: "super", adminId: admin.id, email: admin.email }, ACCESS_EXPIRES);
  const refreshToken = generateRefreshToken();
  const expiresAt = new Date(Date.now() + REFRESH_DAYS * 86400000);
  await query("INSERT INTO refresh_tokens (token, super_admin_id, expires_at) VALUES ($1,$2,$3)", [refreshToken, admin.id, expiresAt]);
  res.json({ token, refreshToken, admin: { id: admin.id, email: admin.email } });
});

const employeeLoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

// O email de cada funcionário é único em toda a plataforma (não só dentro do
// seu negócio), por isso o login não precisa de pedir nenhum código de negócio.
authRouter.post("/auth/login", loginLimiter, async (req, res) => {
  const parsed = employeeLoginSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Dados de login inválidos." });
  const { email, password } = parsed.data;
  if (await accountLocked(email, "employee")) return res.status(429).json(LOCKED_MSG);

  const emp = (
    await query(
      `SELECT e.*, b.name AS business_name, b.active AS business_active
       FROM employees e JOIN businesses b ON b.id = e.business_id
       WHERE lower(e.email) = lower($1) AND e.active = true`,
      [email]
    )
  ).rows[0];
  const ok = emp && (await verifyPassword(password, emp.password_hash));
  await query(
    "INSERT INTO login_attempts (email, success, ip, user_agent, employee_id, business_id, login_type) VALUES ($1,$2,$3,$4,$5,$6,'employee')",
    [email.toLowerCase(), !!ok, req.ip, (req.headers["user-agent"] || "").slice(0, 255), ok ? emp.id : null, ok ? emp.business_id : null]
  );
  if (!ok) return res.status(401).json({ error: "Email ou senha incorrectos." });
  if (!emp.business_active) return res.status(403).json({ error: "Conta de negócio inactiva." });

  const demoBiz = (await query("SELECT is_demo, demo_expires_at FROM businesses WHERE id = $1", [emp.business_id])).rows[0];
  if (demoBiz && demoBiz.is_demo && demoBiz.demo_expires_at && new Date(demoBiz.demo_expires_at) < new Date()) {
    return res.status(403).json({ error: "Conta demonstração expirada. Contacte o representante VendasB2B para activar a sua conta." });
  }

  let filiais = [{ id: emp.business_id, name: emp.business_name }];
  if (emp.role === "dono" || emp.role === "gerente") {
    const biz = (await query("SELECT id, name, parent_business_id FROM businesses WHERE id = $1", [emp.business_id])).rows[0];
    const rootId = biz.parent_business_id || biz.id;
    const group = (
      await query(
        "SELECT id, name FROM businesses WHERE active = true AND (id = $1 OR parent_business_id = $1) ORDER BY (id = $1) DESC, name",
        [rootId]
      )
    ).rows;
    if (group.length > 1) filiais = group;
  }
  if (emp.allowed_filiais && emp.allowed_filiais.length > 0) {
    filiais = filiais.filter((f) => emp.allowed_filiais.includes(f.id));
    if (!filiais.length) filiais = [{ id: emp.business_id, name: emp.business_name }];
  }
  const groupBusinessIds = filiais.map((f) => f.id);

  const token = signToken({ type: "employee", businessId: emp.business_id, employeeId: emp.id, role: emp.role, name: emp.name, groupBusinessIds }, ACCESS_EXPIRES);
  const refreshToken = generateRefreshToken();
  const expiresAt = new Date(Date.now() + REFRESH_DAYS * 86400000);
  await query("INSERT INTO refresh_tokens (token, employee_id, business_id, expires_at) VALUES ($1,$2,$3,$4)", [refreshToken, emp.id, emp.business_id, expiresAt]);
  res.json({
    token,
    refreshToken,
    business: { id: emp.business_id, name: emp.business_name },
    employee: { id: emp.id, name: emp.name, role: emp.role, email: emp.email },
    filiais,
  });
});

authRouter.post("/auth/refresh", async (req, res) => {
  const { refreshToken } = req.body || {};
  if (!refreshToken) return res.status(400).json({ error: "Refresh token em falta." });

  const rt = (await query("SELECT * FROM refresh_tokens WHERE token = $1 AND revoked = false", [refreshToken])).rows[0];
  if (!rt || new Date(rt.expires_at) < new Date()) {
    if (rt) await query("UPDATE refresh_tokens SET revoked = true WHERE id = $1", [rt.id]);
    return res.status(401).json({ error: "Sessão expirada. Faça login novamente." });
  }

  // Revogar o token usado e gerar um novo (rotation)
  const claimed = await query("UPDATE refresh_tokens SET revoked = true WHERE id = $1 AND revoked = false RETURNING id", [rt.id]);
  if (!claimed.rows.length) return res.status(401).json({ error: "Sessão expirada. Faça login novamente." });
  const newRefresh = generateRefreshToken();
  const expiresAt = new Date(Date.now() + REFRESH_DAYS * 86400000);

  if (rt.super_admin_id) {
    const admin = (await query("SELECT id, email FROM super_admins WHERE id = $1", [rt.super_admin_id])).rows[0];
    if (!admin) return res.status(401).json({ error: "Conta não encontrada." });
    const token = signToken({ type: "super", adminId: admin.id, email: admin.email }, ACCESS_EXPIRES);
    await query("INSERT INTO refresh_tokens (token, super_admin_id, expires_at) VALUES ($1,$2,$3)", [newRefresh, admin.id, expiresAt]);
    return res.json({ token, refreshToken: newRefresh });
  }

  const emp = (await query(
    `SELECT e.*, b.name AS business_name, b.active AS business_active
     FROM employees e JOIN businesses b ON b.id = e.business_id
     WHERE e.id = $1 AND e.active = true`, [rt.employee_id]
  )).rows[0];
  if (!emp || !emp.business_active) return res.status(401).json({ error: "Conta inactiva." });
  // Conta demonstração expirada não pode continuar a renovar a sessão (o login já o bloqueia).
  const demoBiz = (await query("SELECT is_demo, demo_expires_at FROM businesses WHERE id = $1", [emp.business_id])).rows[0];
  if (demoBiz && demoBiz.is_demo && demoBiz.demo_expires_at && new Date(demoBiz.demo_expires_at) < new Date()) {
    return res.status(401).json({ error: "Conta demonstração expirada." });
  }

  let filiais = [{ id: emp.business_id, name: emp.business_name }];
  if (emp.role === "dono" || emp.role === "gerente") {
    const biz = (await query("SELECT id, parent_business_id FROM businesses WHERE id = $1", [emp.business_id])).rows[0];
    const rootId = biz.parent_business_id || biz.id;
    const group = (await query("SELECT id, name FROM businesses WHERE active = true AND (id = $1 OR parent_business_id = $1) ORDER BY (id = $1) DESC, name", [rootId])).rows;
    if (group.length > 1) filiais = group;
  }
  if (emp.allowed_filiais && emp.allowed_filiais.length > 0) {
    filiais = filiais.filter((f) => emp.allowed_filiais.includes(f.id));
    if (!filiais.length) filiais = [{ id: emp.business_id, name: emp.business_name }];
  }
  const groupBusinessIds = filiais.map((f) => f.id);
  const token = signToken({ type: "employee", businessId: emp.business_id, employeeId: emp.id, role: emp.role, name: emp.name, groupBusinessIds }, ACCESS_EXPIRES);
  await query("INSERT INTO refresh_tokens (token, employee_id, business_id, expires_at) VALUES ($1,$2,$3,$4)", [newRefresh, emp.id, emp.business_id, expiresAt]);
  res.json({ token, refreshToken: newRefresh });
});

authRouter.post("/auth/logout", async (req, res) => {
  const { refreshToken } = req.body || {};
  if (refreshToken) await query("UPDATE refresh_tokens SET revoked = true WHERE token = $1", [refreshToken]);
  res.json({ ok: true });
});

authRouter.get("/auth/me", requireAuth, async (req, res) => {
  res.json({ auth: req.auth });
});

// --- Recuperação de senha ---
const forgotLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 5, standardHeaders: true, legacyHeaders: false });
const resetLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false });
const resetFails = new Map(); // employeeId -> nº de códigos errados (em memória)

authRouter.post("/auth/forgot-password", forgotLimiter, async (req, res) => {
  const { email } = req.body || {};
  if (!email) return res.status(400).json({ error: "Email obrigatório." });
  const emp = (await query("SELECT id, name, email FROM employees WHERE lower(email) = lower($1) AND active = true", [email])).rows[0];
  // Resposta genérica para não revelar se o email existe
  if (!emp) return res.json({ ok: true });
  const code = crypto.randomInt(100000, 1000000).toString();
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 min
  await query("DELETE FROM password_reset_tokens WHERE employee_id = $1", [emp.id]);
  await query("INSERT INTO password_reset_tokens (employee_id, code, expires_at) VALUES ($1,$2,$3)", [emp.id, code, expiresAt]);
  try {
    const escHtml = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    await sendEmail(emp.email, "Código de recuperação — VENDASB2B",
      `<div style="font-family:Arial,sans-serif;max-width:400px;margin:auto;text-align:center">
        <div style="background:linear-gradient(135deg,#4F46E5,#7C3AED);color:#fff;padding:20px;border-radius:12px 12px 0 0">
          <div style="font-size:20px;font-weight:bold">VENDASB2B</div>
        </div>
        <div style="border:1px solid #E5E7EB;border-top:none;border-radius:0 0 12px 12px;padding:24px">
          <p>Olá <strong>${escHtml(emp.name)}</strong>,</p>
          <p>O seu código de recuperação é:</p>
          <div style="font-size:32px;font-weight:bold;letter-spacing:6px;color:#4F46E5;margin:16px 0">${code}</div>
          <p style="color:#64748B;font-size:13px">Este código expira em 15 minutos.</p>
        </div>
      </div>`);
  } catch {}
  res.json({ ok: true });
});

const passwordRule = z.string().min(6).regex(/[a-zA-Z]/).regex(/[0-9]/);

authRouter.post("/auth/reset-password", resetLimiter, async (req, res) => {
  const { email, code, newPassword } = req.body || {};
  if (!email || !code || !newPassword) return res.status(400).json({ error: "Dados em falta." });
  const parsed = passwordRule.safeParse(newPassword);
  if (!parsed.success) return res.status(400).json({ error: "A senha deve ter pelo menos 6 caracteres, com letras e números." });
  const emp = (await query("SELECT id FROM employees WHERE lower(email) = lower($1) AND active = true", [email])).rows[0];
  if (!emp) return res.status(400).json({ error: "Código inválido ou expirado." });
  const tok = (await query("SELECT * FROM password_reset_tokens WHERE employee_id = $1 AND code = $2 AND expires_at > NOW()", [emp.id, String(code)])).rows[0];
  if (!tok) {
    // O código tem só 6 dígitos e o limiter é por IP: sem um limite por conta, IPs rodados
    // permitiam adivinhá-lo. Ao fim de 5 falhas o código é invalidado (é preciso pedir outro).
    const falhas = (resetFails.get(emp.id) || 0) + 1;
    if (falhas >= 5) {
      resetFails.delete(emp.id);
      await query("DELETE FROM password_reset_tokens WHERE employee_id = $1", [emp.id]);
    } else {
      resetFails.set(emp.id, falhas);
    }
    return res.status(400).json({ error: "Código inválido ou expirado." });
  }
  resetFails.delete(emp.id);
  const hash = await hashPassword(newPassword);
  await query("UPDATE employees SET password_hash = $1 WHERE id = $2", [hash, emp.id]);
  await query("DELETE FROM password_reset_tokens WHERE employee_id = $1", [emp.id]);
  // A nova senha invalida as sessões existentes (refresh tokens).
  await query("UPDATE refresh_tokens SET revoked = true WHERE employee_id = $1", [emp.id]);
  res.json({ ok: true });
});

// --- Conta demonstração (2 passos: enviar código → confirmar e criar) ---
const demoLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false });

const demoSchema = z.object({
  businessName: z.string().min(2).max(200),
  ownerName: z.string().min(2).max(200),
  email: z.string().email(),
  phone: z.string().max(50).optional().default(""),
  representative: z.string().max(200).optional().default(""),
  plan: z.enum(["basico", "profissional", "vitalicio"]).optional().default("basico"),
});

function generatePassword() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
  let pwd = "";
  for (let i = 0; i < 8; i++) pwd += chars[crypto.randomInt(chars.length)];
  return pwd;
}

authRouter.post("/auth/demo", demoLimiter, async (req, res) => {
  const parsed = demoSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Preencha todos os campos obrigatórios." });
  const { businessName, ownerName, email, phone, representative, plan } = parsed.data;

  if (!isValidEmailFormat(email)) return res.status(400).json({ error: "Formato de email inválido." });
  if (isDisposableEmail(email)) return res.status(400).json({ error: "Não são aceites emails temporários/descartáveis. Use um email real." });

  const existing = (await query("SELECT id FROM employees WHERE lower(email) = lower($1)", [email])).rows[0];
  if (existing) return res.status(409).json({ error: "Já existe uma conta com este email." });

  const password = generatePassword();
  const hash = await hashPassword(password);
  const slug = businessName.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40) + "-" + crypto.randomInt(1000000);

  try {
    await withTransaction(async (client) => {
      const biz = (await client.query(
        `INSERT INTO businesses (name, slug, is_demo, demo_expires_at, demo_representative, demo_contact_email, demo_contact_phone, subscription_status, plan, config)
         VALUES ($1, $2, true, now() + interval '3 days', $3, $4, $5, 'ativo', $6, $7::jsonb)
         RETURNING id`,
        [businessName, slug, representative, email, phone, plan, JSON.stringify({ businessName })]
      )).rows[0];
      await client.query(
        `INSERT INTO employees (business_id, name, email, password_hash, role, active)
         VALUES ($1, $2, $3, $4, 'dono', true)`,
        [biz.id, ownerName, email.toLowerCase(), hash]
      );
    });
  } catch (e) {
    // Colisão no slug (raríssima) não é email duplicado: pede para tentar de novo.
    if (e.code === "23505" && /slug/.test(e.constraint || "")) return res.status(503).json({ error: "Não foi possível criar a conta agora. Tente novamente." });
    if (e.code === "23505") return res.status(409).json({ error: "Já existe uma conta com este email." });
    throw e;
  }

  sendEmail(email, "Conta demonstração VENDASB2B — Os seus dados de acesso",
    demoBizEmail({ ownerName, businessName, email, password, representative, plan }))
    .catch((e) => console.error("[demo] email failed:", e.message));

  res.status(201).json({ ok: true, email, password, businessName, plan });
});
