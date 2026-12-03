import { Router } from "express";
import { z } from "zod";
import { query, withTransaction } from "../db.js";
import { requireAuth, requireBusiness } from "../auth/middleware.js";
import { requirePermission } from "../permissions.js";
import { logAudit, authEmployee } from "../audit.js";
import { invalidateStoreCache } from "./store.js";

export const payrollRouter = Router({ mergeParams: true });
payrollRouter.use(requireAuth, requireBusiness);

const schema = z.object({
  employeeId: z.string().uuid(),
  employeeName: z.string().min(1),
  mes: z.number().int().min(1).max(12),
  ano: z.number().int().min(2020).max(2099),
  salarioBase: z.number().min(0),
  bonus: z.number().min(0).default(0),
  descontos: z.number().min(0).default(0),
  notas: z.string().optional().default(""),
});

payrollRouter.get("/payroll", requirePermission("gerirEquipa"), async (req, res) => {
  const businessId = req.params.businessId;
  const ano = parseInt(req.query.ano) || new Date().getFullYear();
  const mes = parseInt(req.query.mes) || null;
  let sql = "SELECT * FROM payroll WHERE business_id = $1 AND ano = $2";
  const params = [businessId, ano];
  if (mes) { sql += " AND mes = $3"; params.push(mes); }
  sql += " ORDER BY mes DESC, employee_name ASC";
  const rows = (await query(sql, params)).rows;
  res.json({ payroll: rows });
});

payrollRouter.post("/payroll", requirePermission("gerirEquipa"), async (req, res) => {
  const businessId = req.params.businessId;
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Dados do salário inválidos." });
  const f = parsed.data;
  const emp = (await query("SELECT name FROM employees WHERE id = $1 AND business_id = $2", [f.employeeId, businessId])).rows[0];
  if (!emp) {
    return res.status(404).json({ error: "Funcionário não encontrado neste negócio." });
  }
  f.employeeName = emp.name; // nome vem da BD, não do cliente
  const total = f.salarioBase + f.bonus - f.descontos;
  if (total < 0) return res.status(400).json({ error: "Os descontos não podem exceder o salário + bónus." });
  // Verificação + inserção sob o lock do negócio: dois pedidos simultâneos (duplo clique)
  // não criam dois registos para o mesmo funcionário/mês (a tabela não tem índice único).
  const criado = await withTransaction(async (client) => {
    await client.query("SELECT 1 FROM businesses WHERE id = $1 FOR UPDATE", [businessId]);
    const dup = (await client.query(
      "SELECT 1 FROM payroll WHERE business_id = $1 AND employee_id = $2 AND mes = $3 AND ano = $4",
      [businessId, f.employeeId, f.mes, f.ano]
    )).rows.length;
    if (dup) return false;
    await client.query(
      "INSERT INTO payroll (business_id, employee_id, employee_name, mes, ano, salario_base, bonus, descontos, total, notas, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
      [businessId, f.employeeId, f.employeeName, f.mes, f.ano, f.salarioBase, f.bonus, f.descontos, total, f.notas, authEmployee(req).name]
    );
    return true;
  });
  if (!criado) return res.status(409).json({ error: "Já existe registo de salário para este funcionário neste mês." });
  await logAudit({ businessId, employee: authEmployee(req), acao: "SALARIO", detalhe: `Processou salário de ${f.employeeName} (${f.mes}/${f.ano}): ${total.toFixed(2)} MT` });
  const rows = (await query("SELECT * FROM payroll WHERE business_id = $1 AND ano = $2 ORDER BY mes DESC, employee_name ASC", [businessId, f.ano])).rows;
  invalidateStoreCache(businessId);
  res.json({ payroll: rows });
});

payrollRouter.patch("/payroll/:id/pay", requirePermission("gerirEquipa"), async (req, res) => {
  const businessId = req.params.businessId;
  const row = (await query("SELECT * FROM payroll WHERE id = $1 AND business_id = $2", [req.params.id, businessId])).rows[0];
  if (!row) return res.status(404).json({ error: "Registo não encontrado." });
  if (row.pago) return res.json({ ok: true });
  await query("UPDATE payroll SET pago = true, pago_em = now() WHERE id = $1", [req.params.id]);
  await logAudit({ businessId, employee: authEmployee(req), acao: "SALARIO", detalhe: `Marcou salário de ${row.employee_name} (${row.mes}/${row.ano}) como pago` });
  invalidateStoreCache(businessId);
  res.json({ ok: true });
});

payrollRouter.delete("/payroll/:id", requirePermission("gerirEquipa"), async (req, res) => {
  const businessId = req.params.businessId;
  const row = (await query("SELECT * FROM payroll WHERE id = $1 AND business_id = $2", [req.params.id, businessId])).rows[0];
  if (!row) return res.status(404).json({ error: "Registo não encontrado." });
  await query("DELETE FROM payroll WHERE id = $1", [req.params.id]);
  await logAudit({ businessId, employee: authEmployee(req), acao: "SALARIO", detalhe: `Apagou salário de ${row.employee_name} (${row.mes}/${row.ano})` });
  invalidateStoreCache(businessId);
  res.json({ ok: true });
});
