import { Router } from "express";
import { z } from "zod";
import { query, withTransaction } from "../db.js";
import { requireAuth, requireBusiness, requireRole } from "../auth/middleware.js";
import { buildStoreAndCache, invalidateStoreCache } from "./store.js";
import { logAudit, authEmployee } from "../audit.js";
import { requirePermission } from "../permissions.js";
import { ensureLoteMode } from "./lotes.js";

export const productsRouter = Router({ mergeParams: true });
productsRouter.use(requireAuth, requireBusiness);

const respond = async (res, businessId, status = 200) => res.status(status).json({ store: await buildStoreAndCache(businessId) });

productsRouter.get("/products/paginated", async (req, res) => {
  const businessId = req.params.businessId;
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
  const search = String(req.query.search || "").trim();
  const category = String(req.query.category || "").trim();
  const offset = (page - 1) * limit;

  let where = "business_id = $1";
  const params = [businessId];
  let idx = 2;

  if (search) {
    where += ` AND (lower(name) LIKE $${idx} OR lower(codigo) LIKE $${idx})`;
    params.push(`%${search.toLowerCase()}%`);
    idx++;
  }
  if (category) {
    where += ` AND category = $${idx}`;
    params.push(category);
    idx++;
  }

  const [countRes, rows] = await Promise.all([
    query(`SELECT COUNT(*)::int AS total FROM products WHERE ${where}`, params),
    query(
      `SELECT id, tipo, venda_directa AS "vendaDirecta", codigo, name, category, unit, qtd_itens AS "qtdItens",
              iva_taxa AS "ivaTaxa", price, cost, min_stock AS "minStock", prazo_reembolso AS "prazoReembolso",
              foto, stock, parent_id AS "parentId", consumo, fornecedor_id AS "fornecedorId", active, created_at AS "createdAt"
       FROM products WHERE ${where} ORDER BY name LIMIT $${idx} OFFSET $${idx + 1}`,
      [...params, limit, offset]
    ),
  ]);

  const total = countRes.rows[0].total;
  res.json({
    products: rows.rows.map((p) => ({ ...p, price: Number(p.price), cost: Number(p.cost), stock: Number(p.stock), minStock: Number(p.minStock) })),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  });
});

const transferSchema = z.object({
  toBusinessId: z.string().uuid(),
  productId: z.string().uuid(),
  qty: z.number().positive(),
  nota: z.string().optional().default(""),
});

productsRouter.post("/transfer-stock", requirePermission("loteNovo"), async (req, res) => {
  const parsed = transferSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Dados da transferência inválidos." });
  const fromId = req.params.businessId;
  const { toBusinessId, productId, qty, nota } = parsed.data;

  const allowed = req.auth.type === "super" || (req.auth.groupBusinessIds || [req.auth.businessId]).includes(toBusinessId);
  if (!allowed) return res.status(403).json({ error: "A filial de destino não pertence ao seu grupo." });
  if (toBusinessId === fromId) return res.status(400).json({ error: "Escolha uma filial diferente." });

  const destino = (await query("SELECT name, subscription_status FROM businesses WHERE id = $1 AND active = true", [toBusinessId])).rows[0];
  if (!destino) return res.status(404).json({ error: "Filial de destino não encontrada." });
  if (destino.subscription_status === "suspenso") return res.status(400).json({ error: "A filial de destino está suspensa." });

  const fromBiz = (await query("SELECT name FROM businesses WHERE id = $1", [fromId])).rows[0];

  const prod = (await query("SELECT * FROM products WHERE id = $1 AND business_id = $2", [productId, fromId])).rows[0];
  if (!prod) return res.status(404).json({ error: "Produto não encontrado." });
  if (prod.tipo !== "simples") return res.status(400).json({ error: "Só se transferem produtos simples (sem variantes/lotes/composição)." });

  const hasBatchesOrVariants =
    (await query("SELECT (SELECT count(*) FROM product_batches WHERE product_id=$1)+(SELECT count(*) FROM product_variants WHERE product_id=$1) AS n", [productId])).rows[0].n;
  if (Number(hasBatchesOrVariants) > 0) return res.status(400).json({ error: "Este produto tem lotes/variantes e não pode ser transferido automaticamente." });
  if (Number(prod.stock) < qty) return res.status(400).json({ error: "Stock insuficiente na filial de origem." });

  const who = req.auth.type === "employee" ? { id: req.auth.employeeId, name: req.auth.name } : { id: null, name: "Super-admin" };

  try {
  await withTransaction(async (client) => {
    // Débito condicional: duas transferências simultâneas não deixam o stock negativo.
    const debit = await client.query("UPDATE products SET stock = stock - $1 WHERE id = $2 AND stock >= $1 RETURNING id", [qty, productId]);
    if (!debit.rows.length) throw Object.assign(new Error("Stock insuficiente na filial de origem."), { http: 400 });
    // Serializa transferências para a mesma filial: evita produtos duplicados no destino.
    await client.query("SELECT 1 FROM businesses WHERE id = $1 FOR UPDATE", [toBusinessId]);
    const target = (await client.query("SELECT id FROM products WHERE business_id = $1 AND lower(name) = lower($2) AND tipo = 'simples'", [toBusinessId, prod.name])).rows[0];
    if (target) {
      // Destino com lotes/variantes: o stock de products.stock ficaria "escondido" (não é usado nesse modo).
      const destinoComLotes = Number(
        (await client.query("SELECT (SELECT count(*) FROM product_batches WHERE product_id=$1)+(SELECT count(*) FROM product_variants WHERE product_id=$1) AS n", [target.id])).rows[0].n
      );
      if (destinoComLotes > 0) throw Object.assign(new Error("O produto de destino usa lotes/variantes e não pode receber a transferência automaticamente."), { http: 400 });
      await client.query("UPDATE products SET stock = stock + $1 WHERE id = $2", [qty, target.id]);
    } else {
      await client.query(
        `INSERT INTO products (business_id, name, category, unit, price, cost, stock, min_stock)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [toBusinessId, prod.name, prod.category, prod.unit, prod.price, prod.cost, qty, prod.min_stock]
      );
    }
    // Registo na tabela de transferências
    await client.query(
      `INSERT INTO stock_transfers (from_business_id, to_business_id, product_id, product_name, qty, cost_unit, employee_id, employee_name, nota)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [fromId, toBusinessId, productId, prod.name, qty, prod.cost, who.id, who.name, nota]
    );
    // Audit na origem
    await client.query(
      "INSERT INTO audit_log (business_id, employee_id, employee_name, acao, detalhe, valor) VALUES ($1,$2,$3,'TRANSFERENCIA STOCK',$4,$5)",
      [fromId, who.id, who.name, `${prod.name} × ${qty} enviado para ${destino.name}`, Number(prod.cost) * qty]
    );
    // Audit no destino
    await client.query(
      "INSERT INTO audit_log (business_id, employee_id, employee_name, acao, detalhe, valor) VALUES ($1,$2,$3,'TRANSFERENCIA STOCK RECEBIDA',$4,$5)",
      [toBusinessId, who.id, who.name, `${prod.name} × ${qty} recebido de ${fromBiz?.name || "outra filial"}`, Number(prod.cost) * qty]
    );
  });
  } catch (err) {
    if (err && err.http) return res.status(err.http).json({ error: err.message });
    throw err;
  }

  invalidateStoreCache(toBusinessId);
  await respond(res, fromId);
});

const productSchema = z.object({
  tipo: z.enum(["simples", "variacao", "composicao"]).default("simples"),
  vendaDirecta: z.boolean().default(true),
  name: z.string().min(1),
  codigo: z.string().optional().default(""),
  category: z.string().optional().default("Geral"),
  unit: z.string().optional().default("un"),
  qtdItens: z.number().positive().optional().default(1),
  ivaTaxa: z.number().nullable().optional().default(null),
  price: z.number().min(0).default(0),
  cost: z.number().min(0).default(0),
  minStock: z.number().min(0).default(0),
  prazoReembolso: z.number().min(0).optional().default(0),
  foto: z.string().optional().default(""),
  parentId: z.string().uuid().optional().nullable(),
  consumo: z.number().positive().optional().default(1),
  ingredientes: z.array(z.object({ productId: z.string().uuid(), qty: z.number().min(0) })).optional().default([]),
  fornecedorId: z.string().uuid().optional().nullable(),
  addEstoque: z.boolean().optional().default(false),
  estoqueQtd: z.number().min(0).optional().default(0),
  estoqueValidade: z.string().optional().nullable(),
});

// parentId / ingredientes / fornecedor têm de pertencer ao mesmo negócio (evita
// ligar produtos de outro negócio e, depois, mexer no stock deles nas vendas).
async function refsInvalidas(businessId, { parentId, ingredientes, fornecedorId }) {
  const ids = [...new Set([...(parentId ? [parentId] : []), ...(ingredientes || []).map((i) => i.productId)])];
  if (ids.length) {
    const n = (await query("SELECT COUNT(*)::int AS n FROM products WHERE business_id = $1 AND id = ANY($2::uuid[])", [businessId, ids])).rows[0].n;
    if (n !== ids.length) return "Produto-pai ou ingrediente inválido para este negócio.";
  }
  if (fornecedorId) {
    const n = (await query("SELECT COUNT(*)::int AS n FROM suppliers WHERE business_id = $1 AND id = $2", [businessId, fornecedorId])).rows[0].n;
    if (!n) return "Fornecedor inválido para este negócio.";
  }
  return null;
}

productsRouter.post("/products", requirePermission("produtoAdicionar"), async (req, res) => {
  const parsed = productSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Dados do produto inválidos.", details: parsed.error.flatten() });
  const f = parsed.data;
  const businessId = req.params.businessId;

  if (f.tipo === "variacao" && !f.parentId) return res.status(400).json({ error: "Escolha o produto-pai." });
  if (f.tipo === "composicao" && f.ingredientes.length === 0) return res.status(400).json({ error: "Adicione ao menos um ingrediente." });
  const refErr = await refsInvalidas(businessId, f);
  if (refErr) return res.status(400).json({ error: refErr });

  await withTransaction(async (client) => {
    let cost = f.cost;
    if (f.tipo === "composicao" && !cost) {
      const ids = f.ingredientes.map((i) => i.productId);
      const rows = ids.length ? (await client.query("SELECT id, cost FROM products WHERE id = ANY($1::uuid[])", [ids])).rows : [];
      const costs = Object.fromEntries(rows.map((r) => [r.id, Number(r.cost)]));
      cost = f.ingredientes.reduce((a, ing) => a + (costs[ing.productId] || 0) * ing.qty, 0);
    }

    const stockValue = f.tipo === "simples" && !f.addEstoque ? 0 : f.tipo === "simples" && f.addEstoque && !f.estoqueValidade ? f.estoqueQtd : 0;

    const product = (
      await client.query(
        `INSERT INTO products (business_id, tipo, venda_directa, codigo, name, category, unit, qtd_itens, iva_taxa, price, cost, min_stock, prazo_reembolso, foto, stock, parent_id, consumo, fornecedor_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
        [
          businessId, f.tipo, f.vendaDirecta, f.codigo, f.name, f.category, f.unit, f.qtdItens, f.ivaTaxa, f.price, cost,
          f.minStock, f.prazoReembolso, f.foto, stockValue, f.tipo === "variacao" ? f.parentId : null, f.consumo,
          f.fornecedorId || null,
        ]
      )
    ).rows[0];

    if (f.tipo === "composicao") {
      for (const ing of f.ingredientes) {
        // eslint-disable-next-line no-await-in-loop
        await client.query("INSERT INTO product_combo_items (product_id, ingredient_product_id, qty) VALUES ($1,$2,$3)", [
          product.id, ing.productId, ing.qty,
        ]);
      }
    }
    if (f.tipo === "simples" && f.addEstoque && f.estoqueValidade && f.estoqueQtd > 0) {
      await client.query("INSERT INTO product_batches (product_id, qty, initial_qty, cost_total, expiry_date) VALUES ($1,$2,$2,$3,$4)", [product.id, f.estoqueQtd, cost * f.estoqueQtd, f.estoqueValidade]);
    }
    if (f.tipo === "simples" && f.addEstoque && f.estoqueQtd > 0) {
      await client.query("INSERT INTO purchases (business_id, supplier_id, product_id, qty, cost, total) VALUES ($1,$2,$3,$4,$5,$6)", [
        businessId, f.fornecedorId || null, product.id, f.estoqueQtd, cost, cost * f.estoqueQtd,
      ]);
    }
    await logAudit({ businessId, employee: authEmployee(req), acao: "PRODUTO", detalhe: `Criou o produto "${f.name}"`, valor: f.price, entityType: "produto", entityId: product.id }, (t, p) => client.query(t, p));
  });

  await respond(res, businessId, 201);
});

// Para o PATCH, todos os campos são genuinamente opcionais e SEM valor por
// omissão — um campo ausente tem de ficar `undefined` (e não ser preenchido
// com um default do zod), para o handler conseguir preservar o valor actual.
const updateSchema = z.object({
  tipo: z.enum(["simples", "variacao", "composicao"]).optional(),
  vendaDirecta: z.boolean().optional(),
  name: z.string().min(1).optional(),
  codigo: z.string().optional(),
  category: z.string().optional(),
  unit: z.string().optional(),
  qtdItens: z.number().positive().optional(),
  ivaTaxa: z.number().nullable().optional(),
  price: z.number().min(0).optional(),
  cost: z.number().min(0).optional(),
  minStock: z.number().min(0).optional(),
  prazoReembolso: z.number().min(0).optional(),
  foto: z.string().optional(),
  parentId: z.string().uuid().nullable().optional(),
  consumo: z.number().positive().optional(),
  ingredientes: z.array(z.object({ productId: z.string().uuid(), qty: z.number().min(0) })).optional(),
  fornecedorId: z.string().uuid().nullable().optional(),
  active: z.boolean().optional(),
});

// Percorre parent_id e ingredientes a partir de `starts`; true se alcançar `alvo`.
async function alcancaProduto(businessId, starts, alvo) {
  const vistos = new Set();
  let fila = [...starts];
  while (fila.length) {
    if (fila.includes(alvo)) return true;
    fila = fila.filter((x) => !vistos.has(x));
    fila.forEach((x) => vistos.add(x));
    if (!fila.length) break;
    const r = await query(
      `SELECT parent_id AS n FROM products WHERE business_id = $1 AND id = ANY($2::uuid[]) AND parent_id IS NOT NULL
       UNION SELECT ci.ingredient_product_id AS n FROM product_combo_items ci JOIN products p ON p.id = ci.product_id
       WHERE p.business_id = $1 AND ci.product_id = ANY($2::uuid[])`,
      [businessId, fila]
    );
    fila = r.rows.map((x) => x.n);
  }
  return false;
}

productsRouter.patch("/products/:id", requirePermission("produtoEditar"), async (req, res) => {
  const parsed = updateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Dados inválidos.", details: parsed.error.flatten() });
  const f = parsed.data;
  const { businessId, id } = req.params;

  const existing = (await query("SELECT * FROM products WHERE id = $1 AND business_id = $2", [id, businessId])).rows[0];
  if (!existing) return res.status(404).json({ error: "Produto não encontrado." });
  if (f.parentId === id || (f.ingredientes || []).some((i) => i.productId === id)) {
    return res.status(400).json({ error: "Um produto não pode depender de si próprio." });
  }
  const refErr = await refsInvalidas(businessId, f);
  if (refErr) return res.status(400).json({ error: refErr });
  // Impede ciclos de dependência (A->B->A) que fariam todas as vendas falhar.
  const novosDeps = [f.parentId, ...(f.ingredientes || []).map((i) => i.productId)].filter(Boolean);
  if (novosDeps.length && (await alcancaProduto(businessId, novosDeps, id))) {
    return res.status(400).json({ error: "Dependência circular: um dos produtos escolhidos já depende deste." });
  }

  await withTransaction(async (client) => {
    await client.query(
      `UPDATE products SET tipo=$1, venda_directa=$2, codigo=$3, name=$4, category=$5, unit=$6, qtd_itens=$7, iva_taxa=$8,
       price=$9, cost=$10, min_stock=$11, prazo_reembolso=$12, foto=$13, parent_id=$14, consumo=$15, fornecedor_id=$16,
       active = COALESCE($17, active)
       WHERE id = $18`,
      [
        f.tipo ?? existing.tipo, f.vendaDirecta ?? existing.venda_directa, f.codigo ?? existing.codigo, f.name ?? existing.name,
        f.category ?? existing.category, f.unit ?? existing.unit, f.qtdItens ?? existing.qtd_itens, f.ivaTaxa !== undefined ? f.ivaTaxa : existing.iva_taxa,
        f.price ?? existing.price, f.cost ?? existing.cost, f.minStock ?? existing.min_stock, f.prazoReembolso ?? existing.prazo_reembolso,
        f.foto ?? existing.foto, (f.tipo ?? existing.tipo) === "variacao" ? f.parentId ?? existing.parent_id : null,
        f.consumo ?? existing.consumo, f.fornecedorId !== undefined ? f.fornecedorId : existing.fornecedor_id, f.active ?? null, id,
      ]
    );
    if (f.ingredientes) {
      await client.query("DELETE FROM product_combo_items WHERE product_id = $1", [id]);
      for (const ing of f.ingredientes) {
        // eslint-disable-next-line no-await-in-loop
        await client.query("INSERT INTO product_combo_items (product_id, ingredient_product_id, qty) VALUES ($1,$2,$3)", [id, ing.productId, ing.qty]);
      }
    }
    const campos = [
      ["name", "nome", existing.name],
      ["price", "preço", Number(existing.price)],
      ["cost", "custo", Number(existing.cost)],
      ["category", "categoria", existing.category],
      ["minStock", "stock mínimo", Number(existing.min_stock)],
      ["active", "activo", existing.active],
    ];
    const mudancas = campos
      .filter(([k]) => f[k] !== undefined && String(f[k]) !== String(campos.find((c) => c[0] === k)[2]))
      .map(([k, lbl]) => `${lbl}: "${campos.find((c) => c[0] === k)[2]}" → "${f[k]}"`)
      .join("; ");
    const oldPrice = Number(existing.price), newPrice = Number(f.price ?? existing.price);
    const oldCost = Number(existing.cost), newCost = Number(f.cost ?? existing.cost);
    if (oldPrice !== newPrice || oldCost !== newCost) {
      await client.query(
        "INSERT INTO price_history (business_id, product_id, old_price, new_price, old_cost, new_cost, employee_name) VALUES ($1,$2,$3,$4,$5,$6,$7)",
        [businessId, id, oldPrice, newPrice, oldCost, newCost, authEmployee(req).name]
      );
    }
    await logAudit({ businessId, employee: authEmployee(req), acao: "PRODUTO", detalhe: `Editou o produto "${f.name ?? existing.name}"${mudancas ? ` (${mudancas})` : ""}`, entityType: "produto", entityId: id }, (t, p) => client.query(t, p));
  });

  await respond(res, businessId);
});

productsRouter.delete("/products/:id", requirePermission("produtoApagar"), async (req, res) => {
  const { businessId, id } = req.params;
  const dependents = (
    await query(
      "SELECT 1 FROM products WHERE business_id = $1 AND parent_id = $2 UNION SELECT 1 FROM product_combo_items ci JOIN products p ON p.id = ci.product_id WHERE p.business_id = $1 AND ci.ingredient_product_id = $2",
      [businessId, id]
    )
  ).rows;
  if (dependents.length) return res.status(409).json({ error: "Não é possível apagar: outro produto depende deste." });
  const antes = (await query("SELECT name FROM products WHERE id = $1 AND business_id = $2", [id, businessId])).rows[0];
  await query("DELETE FROM products WHERE id = $1 AND business_id = $2", [id, businessId]);
  if (antes) await logAudit({ businessId, employee: authEmployee(req), acao: "PRODUTO", detalhe: `Apagou o produto "${antes.name}"`, entityType: "produto", entityId: id });
  await respond(res, businessId);
});

productsRouter.post("/products/:id/duplicate", requirePermission("produtoAdicionar"), async (req, res) => {
  const { businessId, id } = req.params;
  const orig = (await query("SELECT * FROM products WHERE id = $1 AND business_id = $2", [id, businessId])).rows[0];
  if (!orig) return res.status(404).json({ error: "Produto não encontrado." });
  const newName = orig.name + " (cópia)";
  const dup = await withTransaction(async (client) => {
    const d = (await client.query(
      `INSERT INTO products (business_id, tipo, venda_directa, codigo, name, category, unit, qtd_itens, iva_taxa, price, cost, min_stock, prazo_reembolso, foto, stock, parent_id, consumo, fornecedor_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,0,$15,$16,$17) RETURNING id`,
      [businessId, orig.tipo, orig.venda_directa, "", newName, orig.category, orig.unit, orig.qtd_itens, orig.iva_taxa, orig.price, orig.cost, orig.min_stock, orig.prazo_reembolso, orig.foto, orig.parent_id, orig.consumo, orig.fornecedor_id]
    )).rows[0];
    if (orig.tipo === "composicao") {
      const ings = (await client.query("SELECT * FROM product_combo_items WHERE product_id = $1", [id])).rows;
      for (const ing of ings) {
        await client.query("INSERT INTO product_combo_items (product_id, ingredient_product_id, qty) VALUES ($1,$2,$3)", [d.id, ing.ingredient_product_id, ing.qty]);
      }
    }
    return d;
  });
  await logAudit({ businessId, employee: authEmployee(req), acao: "PRODUTO", detalhe: `Duplicou o produto "${orig.name}" → "${newName}"`, entityType: "produto", entityId: dup.id });
  await respond(res, businessId, 201);
});

productsRouter.post("/products/:id/stock-adjust", requirePermission("produtoEditar"), async (req, res) => {
  const delta = Number(req.body?.delta);
  if (!Number.isFinite(delta)) return res.status(400).json({ error: "Quantidade inválida." });
  const { businessId, id } = req.params;
  await query(
    "UPDATE products SET stock = GREATEST(0, stock + $1) WHERE id = $2 AND business_id = $3 AND NOT EXISTS (SELECT 1 FROM product_variants WHERE product_id = $2) AND NOT EXISTS (SELECT 1 FROM product_batches WHERE product_id = $2)",
    [delta, id, businessId]
  );
  await respond(res, businessId);
});

productsRouter.post("/products/:id/variants", requirePermission("produtoEditar"), async (req, res) => {
  const label = String(req.body?.label || "").trim();
  if (!label) return res.status(400).json({ error: "Indique um nome para a variação." });
  const { businessId, id } = req.params;
  await query("INSERT INTO product_variants (product_id, label, stock) SELECT id, $1, 0 FROM products WHERE id = $2 AND business_id = $3", [
    label, id, businessId,
  ]);
  await respond(res, businessId, 201);
});

productsRouter.post("/products/:id/variants/:variantId/adjust", requirePermission("produtoEditar"), async (req, res) => {
  const delta = Number(req.body?.delta);
  if (!Number.isFinite(delta)) return res.status(400).json({ error: "Quantidade inválida." });
  const { businessId, id, variantId } = req.params;
  await query(
    "UPDATE product_variants v SET stock = GREATEST(0, v.stock + $1) FROM products p WHERE v.id = $2 AND v.product_id = p.id AND p.id = $3 AND p.business_id = $4",
    [delta, variantId, id, businessId]
  );
  await respond(res, businessId);
});

productsRouter.post("/products/:id/batches", requirePermission("loteNovo"), async (req, res) => {
  const qty = Number(req.body?.qty);
  const expiryDate = req.body?.expiryDate || null;
  if (!Number.isFinite(qty) || qty <= 0) return res.status(400).json({ error: "Quantidade inválida." });
  const { businessId, id } = req.params;
  const encontrado = await withTransaction(async (client) => {
    const product = (await client.query("SELECT * FROM products WHERE id = $1 AND business_id = $2", [id, businessId])).rows[0];
    if (!product) return false;
    // Converte o stock simples existente num lote inicial, senão ficaria "escondido" ao passar a gerir por lotes.
    await ensureLoteMode(client, product, businessId, authEmployee(req).name);
    await client.query("INSERT INTO product_batches (product_id, qty, initial_qty, expiry_date) VALUES ($1,$2,$2,$3)", [id, qty, expiryDate]);
    return true;
  });
  if (!encontrado) return res.status(404).json({ error: "Produto não encontrado." });
  await respond(res, businessId, 201);
});

const bulkRowSchema = z.object({
  name: z.string(),
  category: z.string().optional(),
  unit: z.string().optional(),
  price: z.union([z.number(), z.string()]).optional(),
  cost: z.union([z.number(), z.string()]).optional(),
  stock: z.union([z.number(), z.string()]).optional(),
  minStock: z.union([z.number(), z.string()]).optional(),
});

productsRouter.post("/products/bulk-import", requirePermission("produtoAdicionar"), async (req, res) => {
  const parsed = z.array(bulkRowSchema).safeParse(req.body?.rows);
  if (!parsed.success) return res.status(400).json({ error: "Ficheiro inválido." });
  const businessId = req.params.businessId;
  let created = 0;
  let updated = 0;
  let skipped = 0;

  await withTransaction(async (client) => {
    for (const row of parsed.data) {
      if (!row.name) continue;
      // eslint-disable-next-line no-await-in-loop
      const existing = (
        await client.query("SELECT id FROM products WHERE business_id = $1 AND lower(name) = lower($2)", [businessId, row.name])
      ).rows[0];
      if (existing) {
        // eslint-disable-next-line no-await-in-loop
        const hasVariantsOrBatches = (
          await client.query(
            "SELECT (SELECT count(*) FROM product_variants WHERE product_id = $1) + (SELECT count(*) FROM product_batches WHERE product_id = $1) AS n",
            [existing.id]
          )
        ).rows[0].n;
        if (Number(hasVariantsOrBatches) > 0) {
          skipped++;
          continue;
        }
        // eslint-disable-next-line no-await-in-loop
        await client.query(
          "UPDATE products SET price = COALESCE(NULLIF($1::numeric,0), price), cost = COALESCE(NULLIF($2::numeric,0), cost), stock = stock + $3::numeric WHERE id = $4",
          [Math.max(0, Number(row.price) || 0), Math.max(0, Number(row.cost) || 0), Math.max(0, Number(row.stock) || 0), existing.id]
        );
        updated++;
      } else {
        // eslint-disable-next-line no-await-in-loop
        await client.query(
          "INSERT INTO products (business_id, name, category, unit, price, cost, stock, min_stock) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
          [businessId, row.name, row.category || "Geral", row.unit || "un", Math.max(0, Number(row.price) || 0), Math.max(0, Number(row.cost) || 0), Math.max(0, Number(row.stock) || 0), Math.max(0, Number(row.minStock) || 0)]
        );
        created++;
      }
    }
  });

  const store = await buildStoreAndCache(businessId);
  res.json({ store, summary: { created, updated, skipped } });
});

productsRouter.post("/categories", requirePermission("categoriaAdicionar"), async (req, res) => {
  const name = String(req.body?.name || "").trim();
  if (!name) return res.status(400).json({ error: "Indique um nome de categoria." });
  const businessId = req.params.businessId;
  await query("INSERT INTO categories (business_id, name) VALUES ($1,$2) ON CONFLICT DO NOTHING", [businessId, name]);
  await logAudit({ businessId, employee: authEmployee(req), acao: "CATEGORIA", detalhe: `Criou a categoria "${name}"`, entityType: "categoria", entityId: name });
  await respond(res, businessId, 201);
});

// Renomear uma categoria (actualiza também os produtos que a usam).
productsRouter.patch("/categories/:name", requirePermission("produtoEditar"), async (req, res) => {
  const businessId = req.params.businessId;
  const antigo = req.params.name;
  const novo = String(req.body?.name || "").trim();
  if (!novo) return res.status(400).json({ error: "Indique o novo nome." });
  if (novo !== antigo) {
    const dup = await query("SELECT 1 FROM categories WHERE business_id = $1 AND name = $2", [businessId, novo]);
    if (dup.rows.length) return res.status(409).json({ error: "Já existe uma categoria com esse nome." });
  }
  await withTransaction(async (client) => {
    await client.query("UPDATE categories SET name = $1 WHERE business_id = $2 AND name = $3", [novo, businessId, antigo]);
    await client.query("UPDATE products SET category = $1 WHERE business_id = $2 AND category = $3", [novo, businessId, antigo]);
    await logAudit({ businessId, employee: authEmployee(req), acao: "CATEGORIA", detalhe: `Renomeou a categoria "${antigo}" → "${novo}"`, entityType: "categoria", entityId: novo }, (t, p) => client.query(t, p));
    // mantém o histórico acessível também pelo nome antigo
    await logAudit({ businessId, employee: authEmployee(req), acao: "CATEGORIA", detalhe: `Renomeada para "${novo}"`, entityType: "categoria", entityId: antigo }, (t, p) => client.query(t, p));
  });
  await respond(res, businessId);
});

productsRouter.delete("/categories/:name", requirePermission("produtoApagar"), async (req, res) => {
  const businessId = req.params.businessId;
  await query("DELETE FROM categories WHERE business_id = $1 AND name = $2", [businessId, req.params.name]);
  await logAudit({ businessId, employee: authEmployee(req), acao: "CATEGORIA", detalhe: `Apagou a categoria "${req.params.name}"`, entityType: "categoria", entityId: req.params.name });
  await respond(res, businessId);
});

productsRouter.get("/products/:id/price-history", async (req, res) => {
  const rows = (await query(
    "SELECT id, old_price, new_price, old_cost, new_cost, employee_name, created_at FROM price_history WHERE business_id = $1 AND product_id = $2 ORDER BY created_at DESC LIMIT 50",
    [req.params.businessId, req.params.id]
  )).rows;
  res.json({ history: rows });
});
