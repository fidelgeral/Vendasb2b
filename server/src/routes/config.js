import { Router } from "express";
import { query, withTransaction } from "../db.js";
import { requireAuth, requireBusiness } from "../auth/middleware.js";
import { buildStoreAndCache } from "./store.js";
import { requirePermission } from "../permissions.js";

export const configRouter = Router({ mergeParams: true });
// NOTA: a verificação de permissão fica em cada rota (não no .use), senão o
// middleware bloquearia pedidos de OUTROS routers montados no mesmo caminho.
configRouter.use(requireAuth, requireBusiness);

// Faz merge raso do corpo recebido dentro de businesses.config (cada Tab de
// configuração só envia a secção que alterou, ex.: { iva: {...} }).
configRouter.patch("/config", requirePermission("gerirConfig"), async (req, res) => {
  const businessId = req.params.businessId;
  const patch = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};

  // Transacção com FOR UPDATE: as vendas incrementam config.docSeries com o mesmo lock,
  // por isso um PATCH concorrente não pode repor a numeração de documentos para trás.
  const found = await withTransaction(async (client) => {
    const biz = (await client.query("SELECT config FROM businesses WHERE id = $1 FOR UPDATE", [businessId])).rows[0];
    if (!biz) return false;
    const current = biz.config || {};
    const next = { ...current };
    for (const [key, value] of Object.entries(patch)) {
      next[key] = value && typeof value === "object" && !Array.isArray(value) && typeof current[key] === "object" ? { ...current[key], ...value } : value;
    }
    await client.query("UPDATE businesses SET config = $1::jsonb WHERE id = $2", [JSON.stringify(next), businessId]);
    return true;
  });
  if (!found) return res.status(404).json({ error: "Negócio não encontrado." });
  res.json({ store: await buildStoreAndCache(businessId) });
});

configRouter.patch("/loyalty", requirePermission("gerirConfig"), async (req, res) => {
  const businessId = req.params.businessId;
  const { enabled, pointsPerMt, mtPerPoint } = req.body || {};
  for (const v of [pointsPerMt, mtPerPoint]) {
    if (v !== undefined && v !== null && v !== "" && !(Number.isFinite(Number(v)) && Number(v) > 0)) {
      return res.status(400).json({ error: "Valores de fidelização têm de ser números positivos." });
    }
  }
  // COALESCE: um PATCH parcial (só `enabled`) não repõe os valores configurados pelos de omissão.
  const ppm = pointsPerMt === undefined || pointsPerMt === null || pointsPerMt === "" ? null : Number(pointsPerMt);
  const mpp = mtPerPoint === undefined || mtPerPoint === null || mtPerPoint === "" ? null : Number(mtPerPoint);
  await query(
    "UPDATE businesses SET loyalty_enabled = COALESCE($1::boolean, loyalty_enabled), loyalty_points_per_mt = COALESCE($2, loyalty_points_per_mt), loyalty_mt_per_point = COALESCE($3, loyalty_mt_per_point) WHERE id = $4",
    [enabled === undefined || enabled === null ? null : !!enabled, ppm, mpp, businessId]
  );
  res.json({ store: await buildStoreAndCache(businessId) });
});

configRouter.patch("/theme", requirePermission("gerirConfig"), async (req, res) => {
  const businessId = req.params.businessId;
  const { themeColor, logoUrl } = req.body || {};
  if (themeColor !== undefined && (typeof themeColor !== "string" || !/^#[0-9a-fA-F]{3,8}$/.test(themeColor))) return res.status(400).json({ error: "Cor inválida." });
  if (logoUrl !== undefined && logoUrl !== null && logoUrl !== "" && (typeof logoUrl !== "string" || logoUrl.length > 2000 || !/^(https?:\/\/|data:image\/|\/)/i.test(logoUrl))) return res.status(400).json({ error: "Logo inválido." });
  const sets = [];
  const vals = [];
  let i = 1;
  if (themeColor !== undefined) { sets.push(`theme_color = $${i++}`); vals.push(themeColor); }
  if (logoUrl !== undefined) { sets.push(`logo_url = $${i++}`); vals.push(logoUrl); }
  if (!sets.length) return res.status(400).json({ error: "Nada para atualizar." });
  vals.push(businessId);
  await query(`UPDATE businesses SET ${sets.join(", ")} WHERE id = $${i}`, vals);
  res.json({ store: await buildStoreAndCache(businessId) });
});

configRouter.post("/onboarding-done", requirePermission("gerirConfig"), async (req, res) => {
  const businessId = req.params.businessId;
  await query("UPDATE businesses SET onboarding_done = true WHERE id = $1", [businessId]);
  res.json({ store: await buildStoreAndCache(businessId) });
});

// --- Contas de pagamento personalizáveis ---
configRouter.get("/payment-accounts", async (req, res) => {
  const { rows } = await query(
    `SELECT id, name, tipo, numero, activo, ordem FROM payment_accounts
     WHERE business_id = $1 ORDER BY ordem, name`,
    [req.params.businessId]
  );
  res.json({ accounts: rows });
});

configRouter.post("/payment-accounts", requirePermission("gerirConfig"), async (req, res) => {
  const { name, tipo, numero, activo } = req.body || {};
  if (typeof name !== "string" || !name.trim()) return res.status(400).json({ error: "Nome da conta obrigatório." });
  if (name.trim().length > 100 || String(tipo || "").length > 50 || String(numero || "").length > 100) {
    return res.status(400).json({ error: "Nome, tipo ou número demasiado longo." });
  }
  await query(
    "INSERT INTO payment_accounts (business_id, name, tipo, numero, activo) VALUES ($1,$2,$3,$4,$5)",
    [req.params.businessId, name.trim(), tipo || "outro", numero || "", activo !== false]
  );
  res.json({ store: await buildStoreAndCache(req.params.businessId) });
});

configRouter.patch("/payment-accounts/:id", requirePermission("gerirConfig"), async (req, res) => {
  const { name, tipo, numero, activo, ordem } = req.body || {};
  if (name !== undefined && (typeof name !== "string" || !name.trim() || name.length > 80)) return res.status(400).json({ error: "Nome inválido." });
  if (tipo !== undefined && (typeof tipo !== "string" || tipo.length > 50)) return res.status(400).json({ error: "Tipo inválido." });
  if (numero !== undefined && numero !== null && (typeof numero !== "string" || numero.length > 100)) return res.status(400).json({ error: "Número inválido." });
  const sets = [];
  const vals = [];
  let i = 1;
  if (name !== undefined) { sets.push(`name = $${i++}`); vals.push(name); }
  if (tipo !== undefined) { sets.push(`tipo = $${i++}`); vals.push(tipo); }
  if (numero !== undefined) { sets.push(`numero = $${i++}`); vals.push(numero); }
  if (activo !== undefined) { sets.push(`activo = $${i++}`); vals.push(activo); }
  if (ordem !== undefined) { sets.push(`ordem = $${i++}`); vals.push(ordem); }
  if (!sets.length) return res.status(400).json({ error: "Nada para atualizar." });
  vals.push(req.params.id, req.params.businessId);
  await query(`UPDATE payment_accounts SET ${sets.join(", ")} WHERE id = $${i++} AND business_id = $${i}`, vals);
  res.json({ store: await buildStoreAndCache(req.params.businessId) });
});

configRouter.delete("/payment-accounts/:id", requirePermission("gerirConfig"), async (req, res) => {
  await query("DELETE FROM payment_accounts WHERE id = $1 AND business_id = $2", [req.params.id, req.params.businessId]);
  res.json({ store: await buildStoreAndCache(req.params.businessId) });
});

configRouter.get("/backup", requirePermission("gerirConfig"), async (req, res) => {
  const businessId = req.params.businessId;
  const store = await buildStoreAndCache(businessId);
  if (!store) return res.status(404).json({ error: "Negócio não encontrado." });
  const backup = {
    version: 1,
    exportedAt: new Date().toISOString(),
    businessId,
    businessName: store.name,
    data: {
      config: store.config,
      products: store.products,
      categories: store.categories,
      clients: store.clients,
      employees: store.employees.map(({ permissions, ...e }) => e),
      suppliers: store.suppliers,
      sales: store.sales,
      contasPagar: store.contasPagar,
    },
  };
  res.set("Content-Disposition", `attachment; filename="backup-${store.slug || businessId}-${new Date().toISOString().slice(0, 10)}.json"`);
  res.json(backup);
});
