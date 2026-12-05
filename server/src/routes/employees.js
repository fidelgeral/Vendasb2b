import { Router } from "express";
import { z } from "zod";
import { query } from "../db.js";
import { requireAuth, requireBusiness } from "../auth/middleware.js";
import { hashPassword } from "../auth/hash.js";
import { buildStoreAndCache } from "./store.js";
import { logAudit, authEmployee } from "../audit.js";
import { requirePermission } from "../permissions.js";

async function syncResendContact(email, name) {
  if (!process.env.RESEND_API_KEY || !email) return;
  try {
    await fetch("https://api.resend.com/contacts", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.RESEND_API_KEY}` },
      body: JSON.stringify({ email, first_name: name, unsubscribed: false, audience_id: process.env.RESEND_AUDIENCE_ID || "" }),
    });
  } catch {}
}

export const employeesRouter = Router({ mergeParams: true });
employeesRouter.use(requireAuth, requireBusiness);

const respond = async (res, businessId, status = 200) => res.status(status).json({ store: await buildStoreAndCache(businessId) });

// Garante que nunca se fica sem nenhum administrador (dono) activo — evita o
// bloqueio total do negócio (sem quem gira equipa/configurações).
async function outroDonoActivo(businessId, excluirId) {
  const n = (
    await query("SELECT COUNT(*)::int AS n FROM employees WHERE business_id = $1 AND role = 'dono' AND active = true AND id <> $2", [businessId, excluirId])
  ).rows[0].n;
  return n > 0;
}

const passwordRule = z.string().min(6, "Mínimo 6 caracteres").regex(/[a-zA-Z]/, "Deve ter pelo menos uma letra").regex(/[0-9]/, "Deve ter pelo menos um número");

const employeeSchema = z.object({
  name: z.string().min(1),
  email: z.string().email(),
  phone: z.string().optional().default(""),
  role: z.enum(["dono", "gerente", "caixa", "cozinha"]).default("caixa"),
  docId: z.string().optional().default(""),
  password: passwordRule.optional(),
  genero: z.string().optional().default(""),
  foto: z.string().optional().default(""),
  garcom: z.boolean().optional().default(false),
});

// Só o administrador (ou super-admin) pode criar/editar/remover administradores.
const souAdmin = (req) => req.auth.type === "super" || req.auth.role === "dono";
const NEGADO_ADMIN = { error: "Só o administrador gere administradores." };
async function alvoEhDono(businessId, id) {
  const r = (await query("SELECT role FROM employees WHERE id = $1 AND business_id = $2", [id, businessId])).rows[0];
  return r?.role === "dono";
}

employeesRouter.post("/employees", requirePermission("gerirEquipa"), async (req, res) => {
  const parsed = employeeSchema.safeParse(req.body);
  if (!parsed.success || !parsed.data.password) return res.status(400).json({ error: "Dados inválidos: a senha deve ter pelo menos 6 caracteres, com letras e números." });
  const f = parsed.data;
  const businessId = req.params.businessId;
  if (f.role === "dono" && !souAdmin(req)) return res.status(403).json(NEGADO_ADMIN);

  // O email é único em toda a plataforma (não só dentro deste negócio), pois é
  // ele que identifica a conta no ecrã de login (sem precisar de código de negócio).
  const dup = (await query("SELECT 1 FROM employees WHERE lower(email) = lower($1)", [f.email])).rows.length;
  if (dup) return res.status(409).json({ error: "Já existe uma conta com esse email noutro negócio ou nesta equipa." });

  const passwordHash = await hashPassword(f.password);
  const novo = (
    await query(
      "INSERT INTO employees (business_id, name, email, phone, role, doc_id, password_hash, genero, foto, garcom) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id",
      [businessId, f.name, f.email.toLowerCase(), f.phone, f.role, f.docId, passwordHash, f.genero, f.foto, f.garcom]
    )
  ).rows[0];
  await logAudit({ businessId, employee: authEmployee(req), acao: "EQUIPA", detalhe: `Adicionou o utilizador "${f.name}" (${f.role})`, entityType: "funcionario", entityId: novo.id });
  syncResendContact(f.email, f.name);
  await respond(res, businessId, 201);
});

const employeePatchSchema = z.object({
  name: z.string().min(1).optional(),
  email: z.string().email().optional(),
  phone: z.string().optional(),
  role: z.enum(["dono", "gerente", "caixa", "cozinha"]).optional(),
  docId: z.string().optional(),
  password: passwordRule.optional(),
  genero: z.string().optional(),
  foto: z.string().optional(),
  garcom: z.boolean().optional(),
  allowedFiliais: z.array(z.string().uuid()).nullable().optional(),
});

employeesRouter.patch("/employees/:id", requirePermission("gerirEquipa"), async (req, res) => {
  const parsed = employeePatchSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Dados inválidos." });
  const f = parsed.data;
  const { businessId, id } = req.params;
  const existing = (await query("SELECT * FROM employees WHERE id = $1 AND business_id = $2", [id, businessId])).rows[0];
  if (!existing) return res.status(404).json({ error: "Utilizador não encontrado." });
  if (!souAdmin(req) && (existing.role === "dono" || f.role === "dono")) return res.status(403).json(NEGADO_ADMIN);

  // Não permitir tirar o papel de "dono" ao último administrador activo.
  if (existing.role === "dono" && existing.active && f.role && f.role !== "dono" && !(await outroDonoActivo(businessId, id))) {
    return res.status(409).json({ error: "Este é o único administrador activo. Promova outro a Administrador antes de mudar o papel deste." });
  }

  if (f.email) {
    const dup = (
      await query("SELECT 1 FROM employees WHERE lower(email) = lower($1) AND id <> $2", [f.email, id])
    ).rows.length;
    if (dup) return res.status(409).json({ error: "Já existe uma conta com esse email noutro negócio ou nesta equipa." });
  }

  const passwordHash = f.password ? await hashPassword(f.password) : existing.password_hash;
  const allowedFiliais = f.allowedFiliais !== undefined ? f.allowedFiliais : existing.allowed_filiais;
  await query(
    "UPDATE employees SET name=$1, email=$2, phone=$3, role=$4, doc_id=$5, password_hash=$6, genero=$7, foto=$8, garcom=$9, allowed_filiais=$10 WHERE id = $11",
    [
      f.name ?? existing.name, (f.email ?? existing.email).toLowerCase(), f.phone ?? existing.phone,
      f.role ?? existing.role, f.docId ?? existing.doc_id, passwordHash,
      f.genero ?? existing.genero, f.foto !== undefined ? f.foto : existing.foto, f.garcom ?? existing.garcom, allowedFiliais || null, id,
    ]
  );
  if (f.password) await query("UPDATE refresh_tokens SET revoked = true WHERE employee_id = $1", [id]);
  const campos = { name: "name", email: "email", phone: "phone", role: "role", docId: "doc_id" };
  const mudancas = Object.keys(campos)
    .filter((k) => f[k] !== undefined && String(f[k] ?? "") !== String(existing[campos[k]] ?? ""))
    .map((k) => `${k}: "${existing[campos[k]] ?? ""}" → "${f[k] ?? ""}"`);
  if (f.password) mudancas.push("senha alterada");
  await logAudit({ businessId, employee: authEmployee(req), acao: "EQUIPA", detalhe: `Editou o utilizador "${f.name ?? existing.name}"${mudancas.length ? ` (${mudancas.join("; ")})` : ""}`, entityType: "funcionario", entityId: id });
  if (f.email || f.name) syncResendContact((f.email ?? existing.email).toLowerCase(), f.name ?? existing.name);
  await respond(res, businessId);
});

employeesRouter.delete("/employees/:id", requirePermission("gerirEquipa"), async (req, res) => {
  const { businessId, id } = req.params;
  if (!souAdmin(req) && (await alvoEhDono(businessId, id))) return res.status(403).json(NEGADO_ADMIN);
  const antes = (await query("SELECT name, role, active FROM employees WHERE id = $1 AND business_id = $2", [id, businessId])).rows[0];
  if (antes && antes.role === "dono" && antes.active && !(await outroDonoActivo(businessId, id))) {
    return res.status(409).json({ error: "Não pode remover o único administrador activo. Promova outro a Administrador primeiro." });
  }
  // payroll tem ON DELETE CASCADE: remover apagaria o histórico de salários pagos.
  const temSalarios = (await query("SELECT 1 FROM payroll WHERE employee_id = $1 AND business_id = $2 LIMIT 1", [id, businessId])).rows[0];
  if (temSalarios) {
    return res.status(409).json({ error: "Este utilizador tem salários registados e não pode ser removido (apagaria o histórico). Desactive-o em vez disso." });
  }
  await query("DELETE FROM employees WHERE id = $1 AND business_id = $2", [id, businessId]);
  if (antes) await logAudit({ businessId, employee: authEmployee(req), acao: "EQUIPA", detalhe: `Removeu o utilizador "${antes.name}"`, entityType: "funcionario", entityId: id });
  await respond(res, businessId);
});

employeesRouter.patch("/employees/:id/permissions", requirePermission("gerirEquipa"), async (req, res) => {
  const { businessId, id } = req.params;
  if (!souAdmin(req) && (await alvoEhDono(businessId, id))) return res.status(403).json(NEGADO_ADMIN);
  const perms = req.body && typeof req.body.permissions === "object" && req.body.permissions ? req.body.permissions : {};
  // Só guarda valores booleanos (ignora lixo).
  const limpo = {};
  for (const [k, v] of Object.entries(perms)) if (typeof v === "boolean") limpo[String(k).slice(0, 60)] = v;
  const row = (
    await query("UPDATE employees SET permissions = $1::jsonb WHERE id = $2 AND business_id = $3 RETURNING name", [JSON.stringify(limpo), id, businessId])
  ).rows[0];
  if (row) await logAudit({ businessId, employee: authEmployee(req), acao: "EQUIPA", detalhe: `Atualizou as permissões de "${row.name}"`, entityType: "funcionario", entityId: id });
  await respond(res, businessId);
});

employeesRouter.post("/employees/:id/toggle-active", requirePermission("gerirEquipa"), async (req, res) => {
  const { businessId, id } = req.params;
  if (!souAdmin(req) && (await alvoEhDono(businessId, id))) return res.status(403).json(NEGADO_ADMIN);
  const atual = (await query("SELECT role, active FROM employees WHERE id = $1 AND business_id = $2", [id, businessId])).rows[0];
  if (atual && atual.role === "dono" && atual.active && !(await outroDonoActivo(businessId, id))) {
    return res.status(409).json({ error: "Não pode desativar o único administrador activo." });
  }
  const row = (await query("UPDATE employees SET active = NOT active WHERE id = $1 AND business_id = $2 RETURNING name, active", [id, businessId])).rows[0];
  if (row) await logAudit({ businessId, employee: authEmployee(req), acao: "EQUIPA", detalhe: `${row.active ? "Ativou" : "Desativou"} o utilizador "${row.name}"`, entityType: "funcionario", entityId: id });
  await respond(res, businessId);
});
