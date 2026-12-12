import { Router } from "express";
import { z } from "zod";
import { query, withTransaction } from "../db.js";
import { requireAuth, requireBusiness } from "../auth/middleware.js";
import { buildStoreAndCache } from "./store.js";
import { requirePermission } from "../permissions.js";

export const caixaRouter = Router({ mergeParams: true });
caixaRouter.use(requireAuth, requireBusiness);

const respond = async (res, businessId, status = 200) => res.status(status).json({ store: await buildStoreAndCache(businessId) });

caixaRouter.post("/shifts/open", requirePermission("caixaAbrirFechar"), async (req, res) => {
  const businessId = req.params.businessId;
  const openingCash = Number(req.body?.openingCash) || 0;
  if (openingCash < 0) return res.status(400).json({ error: "Valor inicial inválido." });
  const employeeId = req.auth.type === "employee" ? req.auth.employeeId : null;
  // Bloqueia a linha do negócio: dois pedidos simultâneos não abrem dois turnos.
  const jaAberto = await withTransaction(async (client) => {
    await client.query("SELECT 1 FROM businesses WHERE id = $1 FOR UPDATE", [businessId]);
    const open = (await client.query("SELECT 1 FROM shifts WHERE business_id = $1 AND closed_at IS NULL", [businessId])).rows.length;
    if (open) return true;
    await client.query("INSERT INTO shifts (business_id, opened_by, opening_cash) VALUES ($1,$2,$3)", [businessId, employeeId, openingCash]);
    return false;
  });
  if (jaAberto) return res.status(409).json({ error: "Já existe um turno aberto." });
  await respond(res, businessId, 201);
});

caixaRouter.post("/shifts/close", requirePermission("caixaAbrirFechar"), async (req, res) => {
  const businessId = req.params.businessId;
  // Sem valor (ou não numérico) NÃO pode virar 0 em silêncio: geraria uma quebra de caixa igual ao esperado inteiro.
  const rawClosing = req.body?.closingCash;
  const closingCash = Number(rawClosing);
  if (rawClosing === undefined || rawClosing === null || rawClosing === "" || !Number.isFinite(closingCash) || closingCash < 0) {
    return res.status(400).json({ error: "Valor de fecho inválido." });
  }
  const employeeId = req.auth.type === "employee" ? req.auth.employeeId : null;

  // Bloqueia a linha do negócio (o mesmo lock que as vendas usam): nenhuma venda/movimento
  // entra no turno entre o cálculo do esperado e o fecho, senão a quebra sairia errada.
  const fechou = await withTransaction(async (client) => {
    await client.query("SELECT 1 FROM businesses WHERE id = $1 FOR UPDATE", [businessId]);
    const shift = (await client.query("SELECT * FROM shifts WHERE business_id = $1 AND closed_at IS NULL", [businessId])).rows[0];
    if (!shift) return false;

    const cashIn = (
      await client.query(
        `SELECT COALESCE(SUM((p->>'amount')::numeric), 0) AS total FROM sales s, jsonb_array_elements(s.payments) p
         WHERE s.shift_id = $1 AND s.voided = false AND p->>'method' = 'dinheiro'`,
        [shift.id]
      )
    ).rows[0].total;
    const movs = (
      await client.query(
        `SELECT COALESCE(SUM(amount) FILTER (WHERE tipo = 'entrada'), 0) AS entradas,
                COALESCE(SUM(amount) FILTER (WHERE tipo = 'saida'), 0) AS saidas
         FROM movimentos_caixa WHERE shift_id = $1`,
        [shift.id]
      )
    ).rows[0];

    const expected = Number(shift.opening_cash) + Number(cashIn) + Number(movs.entradas) - Number(movs.saidas);
    // Condicional: dois fechos simultâneos não duplicam a quebra de caixa.
    const fechado = await client.query("UPDATE shifts SET closed_at = now(), closing_cash = $1, expected_cash = $2, closed_by = $3 WHERE id = $4 AND closed_at IS NULL RETURNING id", [
      closingCash, expected, employeeId, shift.id,
    ]);
    if (!fechado.rows.length) return false;

    const shortage = +(expected - closingCash).toFixed(2);
    if (shortage > 0) {
      const empName = req.auth.name || "Sistema";
      await client.query(
        `INSERT INTO cash_shortages (business_id, shift_id, employee_id, employee_name, expected, declared, shortage, nota)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [businessId, shift.id, employeeId, empName, expected, closingCash, shortage, "Diferença detectada ao fechar caixa"]
      );
    }
    return true;
  });
  if (!fechou) return res.status(409).json({ error: "Não há turno aberto." });

  await respond(res, businessId);
});

caixaRouter.post("/shortages/:shortageId/pay", requirePermission("caixaAbrirFechar"), async (req, res) => {
  const businessId = req.params.businessId;
  const { shortageId } = req.params;
  const employeeId = req.auth.type === "employee" ? req.auth.employeeId : null;
  const empName = req.auth.name || "Sistema";

  const row = (await query("SELECT * FROM cash_shortages WHERE id = $1 AND business_id = $2", [shortageId, businessId])).rows[0];
  if (!row) return res.status(404).json({ error: "Registo não encontrado." });
  if (row.paid) return res.status(409).json({ error: "Já foi pago." });

  const pago = await query("UPDATE cash_shortages SET paid = true, paid_at = now() WHERE id = $1 AND paid = false RETURNING id", [shortageId]);
  if (!pago.rows.length) return res.status(409).json({ error: "Já foi pago." });
  await query("INSERT INTO audit_log (business_id, employee_id, employee_name, acao, detalhe, valor) VALUES ($1,$2,$3,$4,$5,$6)", [
    businessId, employeeId, empName, "PAGAMENTO QUEBRA CAIXA", `Operador pagou diferença de ${row.shortage} MT do próprio bolso`, Number(row.shortage),
  ]);
  await respond(res, businessId);
});

caixaRouter.post("/loyalty/redeem", requirePermission("caixaAbrirFechar"), async (req, res) => {
  const businessId = req.params.businessId;
  const { clientId, points } = req.body || {};
  const pts = Math.floor(Number(points));
  if (!clientId || !Number.isFinite(pts) || pts <= 0) return res.status(400).json({ error: "Dados inválidos." });
  // UPDATE condicional e atómico: dois resgates simultâneos não deixam os pontos negativos.
  const redeemed = await withTransaction(async (client) => {
    const upd = await client.query(
      "UPDATE loyalty_points SET points = points - $1, total_redeemed = total_redeemed + $1, updated_at = now() WHERE business_id = $2 AND client_id = $3 AND points >= $1 RETURNING id",
      [pts, businessId, clientId]
    );
    if (!upd.rows.length) return false;
    await client.query("UPDATE clients SET points = GREATEST(0, points - $1) WHERE id = $2 AND business_id = $3", [pts, clientId, businessId]);
    await client.query("INSERT INTO loyalty_history (business_id, client_id, points, tipo, descricao) VALUES ($1,$2,$3,'resgate',$4)", [businessId, clientId, -pts, `Resgate de ${pts} pontos`]);
    return true;
  });
  if (!redeemed) return res.status(409).json({ error: "Pontos insuficientes." });
  await respond(res, businessId);
});

const quebraSchema = z.object({
  productId: z.string().uuid(),
  variantId: z.string().uuid().optional().nullable(),
  qty: z.number().positive(),
  motivo: z.string().optional().default(""),
});

caixaRouter.post("/quebras", requirePermission("quebras"), async (req, res) => {
  const parsed = quebraSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Dados inválidos." });
  const { productId, variantId, qty, motivo } = parsed.data;
  const businessId = req.params.businessId;
  const employee = req.auth.type === "employee" ? { id: req.auth.employeeId, name: req.auth.name } : { id: null, name: "Super-admin" };

  const product = (await query("SELECT * FROM products WHERE id = $1 AND business_id = $2", [productId, businessId])).rows[0];
  if (!product) return res.status(404).json({ error: "Produto não encontrado." });
  if (variantId && !(await query("SELECT 1 FROM product_variants WHERE id = $1 AND product_id = $2", [variantId, productId])).rows.length) {
    return res.status(400).json({ error: "Variação inválida para este produto." });
  }
  const currentShift = (await query("SELECT id FROM shifts WHERE business_id = $1 AND closed_at IS NULL", [businessId])).rows[0];
  const custoImpacto = Number(product.cost) * qty;

  await withTransaction(async (client) => {
    await decrementStock(client, productId, variantId, qty, 0, "quebra");
    await client.query(
      "INSERT INTO quebras (business_id, product_id, variant_id, qty, motivo, custo_impacto, shift_id) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [businessId, productId, variantId || null, qty, motivo, custoImpacto, currentShift ? currentShift.id : null]
    );
    await client.query("INSERT INTO audit_log (business_id, employee_id, employee_name, acao, detalhe, valor) VALUES ($1,$2,$3,$4,$5,$6)", [
      businessId, employee.id, employee.name, "QUEBRA", `${product.name} × ${qty} — ${motivo}`, custoImpacto,
    ]);
  });

  await respond(res, businessId, 201);
});

const movimentoSchema = z.object({
  type: z.enum(["entrada", "saida"]),
  amount: z.number().positive(),
  motivo: z.string().optional().default(""),
  categoria: z.string().optional().default("Outros"),
});

caixaRouter.post("/movimentos", (req, res, next) => requirePermission(req.body && req.body.type === "saida" ? "caixaSaida" : "caixaEntrada")(req, res, next), async (req, res) => {
  const parsed = movimentoSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Dados inválidos." });
  const { type, amount, motivo, categoria } = parsed.data;
  const businessId = req.params.businessId;
  const employee = req.auth.type === "employee" ? { id: req.auth.employeeId, name: req.auth.name } : { id: null, name: "Super-admin" };

  const registado = await withTransaction(async (client) => {
    // Mesmo lock do fecho de caixa/vendas: o movimento não cai num turno que está a fechar.
    await client.query("SELECT 1 FROM businesses WHERE id = $1 FOR UPDATE", [businessId]);
    const currentShift = (await client.query("SELECT id FROM shifts WHERE business_id = $1 AND closed_at IS NULL", [businessId])).rows[0];
    if (!currentShift) return false;
    await client.query(
      "INSERT INTO movimentos_caixa (business_id, shift_id, tipo, categoria, amount, descricao, employee_id) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [businessId, currentShift.id, type, categoria, amount, motivo, employee.id]
    );
    await client.query("INSERT INTO audit_log (business_id, employee_id, employee_name, acao, detalhe, valor) VALUES ($1,$2,$3,$4,$5,$6)", [
      businessId, employee.id, employee.name, type === "entrada" ? "ENTRADA CAIXA" : "SAÍDA CAIXA", `${categoria}${motivo ? " — " + motivo : ""}`, amount,
    ]);
    return true;
  });
  if (!registado) return res.status(409).json({ error: "Abra o caixa primeiro." });

  await respond(res, businessId, 201);
});

// Aplica um decremento de stock respeitando variação/composição/lotes — usado por quebras e vendas.
export async function decrementStock(client, productId, variantId, qty, depth = 0, origem = "venda") {
  // Protecção contra ciclos (variação/composição a apontar uns para os outros) — evita recursão infinita.
  if (depth > 10) throw new Error("Dependência circular de produtos (variação/composição).");
  const product = (await client.query("SELECT * FROM products WHERE id = $1 FOR UPDATE", [productId])).rows[0];
  if (!product) return;

  if (product.tipo === "variacao" && product.parent_id) {
    const consumo = Number(product.consumo) || 1;
    return decrementStock(client, product.parent_id, null, qty * consumo, depth + 1, origem);
  }
  if (product.tipo === "composicao") {
    const ingredientes = (await client.query("SELECT * FROM product_combo_items WHERE product_id = $1", [productId])).rows;
    for (const ing of ingredientes) {
      // eslint-disable-next-line no-await-in-loop
      await decrementStock(client, ing.ingredient_product_id, null, qty * Number(ing.qty), depth + 1, origem);
    }
    return;
  }
  if (variantId) {
    await client.query("UPDATE product_variants SET stock = GREATEST(0, stock - $1) WHERE id = $2", [qty, variantId]);
    return;
  }
  const batches = (await client.query("SELECT * FROM product_batches WHERE product_id = $1 ORDER BY expiry_date ASC NULLS LAST FOR UPDATE", [productId])).rows;
  if (batches.length) {
    let remaining = qty;
    for (const b of batches) {
      if (remaining <= 0) break;
      const take = Math.min(Number(b.qty), remaining);
      if (take <= 0) continue; // lote vazio: não gera movimento nem altera nada
      const saldo = Number(b.qty) - take;
      // eslint-disable-next-line no-await-in-loop
      await client.query("UPDATE product_batches SET qty = qty - $1 WHERE id = $2", [take, b.id]);
      // regista a saída no histórico do lote (para a linha do tempo por lote)
      // eslint-disable-next-line no-await-in-loop
      await client.query(
        `INSERT INTO batch_movements (business_id, batch_id, product_id, tipo, qty, saldo, descricao, employee_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'Sistema')`,
        [product.business_id, b.id, productId, origem === "quebra" ? "quebra" : "saida", -take, saldo, origem === "quebra" ? "Quebra de stock" : "Saída de stock (Venda)"]
      );
      remaining -= take;
    }
    return;
  }
  await client.query("UPDATE products SET stock = GREATEST(0, stock - $1) WHERE id = $2", [qty, productId]);
}

// Inverso de decrementStock — usado ao cancelar uma venda.
export async function incrementStock(client, productId, variantId, qty, depth = 0) {
  if (depth > 10) throw new Error("Dependência circular de produtos (variação/composição).");
  const product = (await client.query("SELECT * FROM products WHERE id = $1", [productId])).rows[0];
  if (!product) return;

  if (product.tipo === "variacao" && product.parent_id) {
    const consumo = Number(product.consumo) || 1;
    return incrementStock(client, product.parent_id, null, qty * consumo, depth + 1);
  }
  if (product.tipo === "composicao") {
    const ingredientes = (await client.query("SELECT * FROM product_combo_items WHERE product_id = $1", [productId])).rows;
    for (const ing of ingredientes) {
      // eslint-disable-next-line no-await-in-loop
      await incrementStock(client, ing.ingredient_product_id, null, qty * Number(ing.qty), depth + 1);
    }
    return;
  }
  if (variantId) {
    await client.query("UPDATE product_variants SET stock = stock + $1 WHERE id = $2", [qty, variantId]);
    return;
  }
  const batch = (await client.query("SELECT * FROM product_batches WHERE product_id = $1 ORDER BY expiry_date DESC NULLS LAST, id LIMIT 1 FOR UPDATE", [productId])).rows[0];
  if (batch) {
    await client.query("UPDATE product_batches SET qty = qty + $1 WHERE id = $2", [qty, batch.id]);
    return;
  }
  await client.query("UPDATE products SET stock = stock + $1 WHERE id = $2", [qty, productId]);
}
