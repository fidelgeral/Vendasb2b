import { useState } from "react";
import { CARD, BORDER, MUTED, TEAL, GREEN, BRICK, GOLD } from "../lib/theme.js";
import { fmtMT, todayStr, daysUntil, DESPESA_CATEGORIAS } from "../lib/utils.js";
import { Plus, X } from "../lib/icons.jsx";
import { StatCard, AcoesEntidade, DetalhesModal, HistoricoEntidadeModal } from "../components/Shared.jsx";
import { useConfirm } from "../components/ConfirmProvider.jsx";

export default function ComprasTab({ store, setStore, api }) {
  const confirmar = useConfirm();
  const [verForn, setVerForn] = useState(null);
  const [editForn, setEditForn] = useState(null);
  const [histForn, setHistForn] = useState(null);
  const [sup, setSup] = useState({ name: "", contacto: "", phone: "", email: "", nuit: "", endereco: "", prazo: "" });
  const [supplierId, setSupplierId] = useState("");
  const [productId, setProductId] = useState("");
  const [qty, setQty] = useState("");
  const [cost, setCost] = useState("");
  const [expiryDate, setExpiryDate] = useState("");

  const addSupplier = async () => {
    if (!sup.name.trim()) return;
    if (!(await confirmar({ title: "Guardar fornecedor?", message: `Vai guardar o fornecedor "${sup.name.trim()}".`, confirmLabel: "Guardar" }))) return;
    setStore(
      await api.createSupplier({
        name: sup.name.trim(), contacto: sup.contacto.trim(), phone: sup.phone.trim(), email: sup.email.trim(),
        nuit: sup.nuit.trim(), endereco: sup.endereco.trim(), prazo: sup.prazo.trim(),
      })
    );
    setSup({ name: "", contacto: "", phone: "", email: "", nuit: "", endereco: "", prazo: "" });
  };
  const removeSupplier = async (s) => {
    if (!(await confirmar({ title: "Apagar fornecedor?", message: `Vai apagar "${s.name}".`, confirmLabel: "Apagar", danger: true }))) return;
    setStore(await api.deleteSupplier(s.id));
  };

  const registerPurchase = async () => {
    if (!supplierId || !productId || !qty) return;
    if (!(await confirmar({ title: "Registar compra?", message: `Vai registar a entrada de ${qty} unidade(s) no stock.`, confirmLabel: "Registar" }))) return;
    setStore(await api.registerPurchase({ supplierId, productId, qty: Number(qty), cost: Number(cost) || 0, expiryDate: expiryDate || null }));
    setQty("");
    setCost("");
  };

  return (
    <div className="space-y-4">
      <div style={{ background: CARD, borderColor: BORDER }} className="border rounded-lg p-3">
        <div className="text-sm font-semibold mb-2">Fornecedores</div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 mb-2">
          <input placeholder="Nome / Empresa *" value={sup.name} onChange={(e) => setSup({ ...sup, name: e.target.value })} style={{ borderColor: BORDER }} className="border rounded-lg px-2.5 py-2 text-sm sm:col-span-2" />
          <input placeholder="Pessoa de contacto" value={sup.contacto} onChange={(e) => setSup({ ...sup, contacto: e.target.value })} style={{ borderColor: BORDER }} className="border rounded-lg px-2.5 py-2 text-sm" />
          <input placeholder="Telefone" value={sup.phone} onChange={(e) => setSup({ ...sup, phone: e.target.value })} style={{ borderColor: BORDER }} className="border rounded-lg px-2.5 py-2 text-sm" />
          <input placeholder="Email" value={sup.email} onChange={(e) => setSup({ ...sup, email: e.target.value })} style={{ borderColor: BORDER }} className="border rounded-lg px-2.5 py-2 text-sm" />
          <input placeholder="NUIT" value={sup.nuit} onChange={(e) => setSup({ ...sup, nuit: e.target.value })} style={{ borderColor: BORDER }} className="border rounded-lg px-2.5 py-2 text-sm" />
          <input placeholder="Endereço" value={sup.endereco} onChange={(e) => setSup({ ...sup, endereco: e.target.value })} style={{ borderColor: BORDER }} className="border rounded-lg px-2.5 py-2 text-sm sm:col-span-2" />
          <input placeholder="Prazo de pagamento (ex: 30 dias)" value={sup.prazo} onChange={(e) => setSup({ ...sup, prazo: e.target.value })} style={{ borderColor: BORDER }} className="border rounded-lg px-2.5 py-2 text-sm" />
        </div>
        <button onClick={addSupplier} style={{ background: TEAL, color: "#fff" }} className="px-4 py-2 rounded-lg text-sm font-medium flex items-center gap-1.5">
          <Plus size={14} /> Adicionar fornecedor
        </button>
        <div className="space-y-1.5 mt-3">
          {store.suppliers.map((s) => (
            <div key={s.id} style={{ borderColor: BORDER }} className="border rounded-lg p-2.5 flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-sm font-semibold">{s.name}</div>
                <div className="text-xs" style={{ color: MUTED }}>
                  {[s.contacto, s.phone, s.email, s.nuit ? "NUIT " + s.nuit : "", s.prazo].filter(Boolean).join(" · ") || "sem detalhes"}
                </div>
                {s.endereco && (
                  <div className="text-xs" style={{ color: MUTED }}>
                    {s.endereco}
                  </div>
                )}
              </div>
              <AcoesEntidade
                onVer={() => setVerForn(s)}
                onEditar={() => setEditForn(s)}
                onHistorico={() => setHistForn(s)}
                onApagar={() => removeSupplier(s)}
              />
            </div>
          ))}
          {store.suppliers.length === 0 && (
            <div className="text-xs" style={{ color: MUTED }}>
              Ainda não há fornecedores registados.
            </div>
          )}
        </div>
      </div>

      <div style={{ background: CARD, borderColor: BORDER }} className="border rounded-lg p-3">
        <div className="text-sm font-semibold mb-2">Registar compra (entrada de stock)</div>
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
          <select value={supplierId} onChange={(e) => setSupplierId(e.target.value)} style={{ borderColor: BORDER }} className="border rounded-lg px-2 py-1.5 text-sm">
            <option value="">Fornecedor</option>
            {store.suppliers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <select value={productId} onChange={(e) => setProductId(e.target.value)} style={{ borderColor: BORDER }} className="border rounded-lg px-2 py-1.5 text-sm">
            <option value="">Produto</option>
            {store.products.filter((p) => (p.tipo || "simples") === "simples").map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <input placeholder="Quantidade" type="number" value={qty} onChange={(e) => setQty(e.target.value)} style={{ borderColor: BORDER }} className="border rounded-lg px-2 py-1.5 text-sm" />
          <input placeholder="Custo unitário" type="number" value={cost} onChange={(e) => setCost(e.target.value)} style={{ borderColor: BORDER }} className="border rounded-lg px-2 py-1.5 text-sm" />
          <input type="date" value={expiryDate} onChange={(e) => setExpiryDate(e.target.value)} style={{ borderColor: BORDER }} className="border rounded-lg px-2 py-1.5 text-sm" />
        </div>
        <button onClick={registerPurchase} style={{ background: TEAL, color: "#fff" }} className="mt-2 flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm">
          <Plus size={14} /> Registar entrada
        </button>
      </div>

      <div className="space-y-1">
        {/* store.purchases já vem ordenado do mais recente para o mais antigo */}
        {store.purchases
          .slice(0, 10)
          .map((p) => {
            const supplier = store.suppliers.find((s) => s.id === p.supplierId);
            const product = store.products.find((pr) => pr.id === p.productId);
            return (
              <div key={p.id} style={{ background: CARD, borderColor: BORDER }} className="border rounded-lg px-2.5 py-1.5 text-xs flex justify-between">
                <span>
                  {product?.name} × {p.qty} — {supplier?.name}
                </span>
                <span style={{ color: MUTED }}>{fmtMT(p.total)}</span>
              </div>
            );
          })}
      </div>

      <ContasPagar store={store} setStore={setStore} api={api} />

      {verForn && (
        <DetalhesModal
          title={verForn.name}
          onClose={() => setVerForn(null)}
          linhas={[
            { label: "Pessoa de contacto", value: verForn.contacto },
            { label: "Telefone", value: verForn.phone },
            { label: "Email", value: verForn.email },
            { label: "NUIT", value: verForn.nuit },
            { label: "Endereço", value: verForn.endereco },
            { label: "Prazo de pagamento", value: verForn.prazo },
          ]}
        />
      )}
      {editForn && (
        <FornecedorEditModal
          fornecedor={editForn}
          onSubmit={async (payload) => { if (!(await confirmar({ title: "Guardar alterações?", message: `Vai guardar o fornecedor "${(payload.name || editForn.name || "").trim()}".`, confirmLabel: "Guardar" }))) return; setStore(await api.updateSupplier(editForn.id, payload)); setEditForn(null); }}
          onClose={() => setEditForn(null)}
        />
      )}
      {histForn && <HistoricoEntidadeModal title={histForn.name} api={api} tipo="fornecedor" id={histForn.id} onClose={() => setHistForn(null)} />}
    </div>
  );
}

function FornecedorEditModal({ fornecedor, onSubmit, onClose }) {
  const [f, setF] = useState({
    name: fornecedor.name || "", contacto: fornecedor.contacto || "", phone: fornecedor.phone || "",
    email: fornecedor.email || "", nuit: fornecedor.nuit || "", endereco: fornecedor.endereco || "", prazo: fornecedor.prazo || "",
  });
  const campo = (k, ph, span) => (
    <input placeholder={ph} value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} style={{ borderColor: BORDER }} className={`border rounded-lg px-2.5 py-2 text-sm ${span || ""}`} />
  );
  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4" onClick={onClose}>
      <div style={{ background: CARD }} className="rounded-2xl p-4 w-full max-w-lg max-h-[90vh] overflow-auto" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-3">
          <div className="text-sm font-semibold">Editar fornecedor</div>
          <button onClick={onClose} style={{ color: MUTED }}><X size={16} /></button>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {campo("name", "Nome / Empresa *", "sm:col-span-2")}
          {campo("contacto", "Pessoa de contacto")}
          {campo("phone", "Telefone")}
          {campo("email", "Email")}
          {campo("nuit", "NUIT")}
          {campo("endereco", "Endereço", "sm:col-span-2")}
          {campo("prazo", "Prazo de pagamento")}
        </div>
        <div className="flex gap-2 mt-3">
          <button onClick={onClose} style={{ background: "#475569", color: "#fff" }} className="flex-1 rounded-lg py-2 text-sm font-semibold">Cancelar</button>
          <button onClick={() => f.name.trim() && onSubmit(f)} style={{ background: TEAL, color: "#fff" }} className="flex-1 rounded-lg py-2 text-sm font-semibold">Guardar</button>
        </div>
      </div>
    </div>
  );
}

function ContasPagar({ store, setStore, api }) {
  const confirmar = useConfirm();
  const [form, setForm] = useState({ descricao: "", categoria: DESPESA_CATEGORIAS[0], valor: "", supplierId: "", vencimento: "" });
  const contas = store.contasPagar || [];
  const abertas = contas.filter((c) => c.estado === "aberta");
  const totalAberto = abertas.reduce((a, c) => a + c.valor, 0);

  // Fluxo de caixa simples: entradas de vendas em dinheiro + movimentos − contas em aberto.
  const vendasDinheiro = store.sales
    .filter((s) => s.status !== "void")
    .reduce((a, s) => a + s.payments.filter((p) => p.method === "dinheiro").reduce((x, p) => x + p.amount, 0), 0);
  const entradas = store.movimentosCaixa.filter((m) => m.type === "entrada").reduce((a, m) => a + m.amount, 0);
  const saidas = store.movimentosCaixa.filter((m) => m.type === "saida").reduce((a, m) => a + m.amount, 0);
  const saldoPrevisto = vendasDinheiro + entradas - saidas - totalAberto;

  const add = async () => {
    if (!form.descricao.trim() || !(Number(form.valor) > 0)) return;
    if (!(await confirmar({ title: "Guardar conta a pagar?", message: `Vai guardar "${form.descricao.trim()}".`, confirmLabel: "Guardar" }))) return;
    setStore(
      await api.addConta({
        descricao: form.descricao.trim(),
        categoria: form.categoria,
        valor: Number(form.valor),
        supplierId: form.supplierId || null,
        vencimento: form.vencimento || null,
      })
    );
    setForm({ descricao: "", categoria: DESPESA_CATEGORIAS[0], valor: "", supplierId: "", vencimento: "" });
  };

  return (
    <div style={{ background: CARD, borderColor: BORDER }} className="border rounded-xl p-3 space-y-3">
      <div className="text-sm font-semibold">Contas a pagar e fluxo de caixa</div>

      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
        <StatCard label="A pagar (em aberto)" value={fmtMT(totalAberto)} />
        <StatCard label="Vendas em dinheiro" value={fmtMT(vendasDinheiro)} />
        <StatCard label="Saldo previsto" value={fmtMT(saldoPrevisto)} sub="após pagar o que está em aberto" />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-5 gap-2">
        <input placeholder="Descrição *" value={form.descricao} onChange={(e) => setForm({ ...form, descricao: e.target.value })} style={{ borderColor: BORDER }} className="border rounded-lg px-2 py-1.5 text-sm sm:col-span-2" />
        <select value={form.categoria} onChange={(e) => setForm({ ...form, categoria: e.target.value })} style={{ borderColor: BORDER }} className="border rounded-lg px-2 py-1.5 text-sm">
          {DESPESA_CATEGORIAS.map((c) => (
            <option key={c} value={c}>{c}</option>
          ))}
        </select>
        <input placeholder="Valor (MT) *" type="number" value={form.valor} onChange={(e) => setForm({ ...form, valor: e.target.value })} style={{ borderColor: BORDER }} className="border rounded-lg px-2 py-1.5 text-sm" />
        <input type="date" value={form.vencimento} onChange={(e) => setForm({ ...form, vencimento: e.target.value })} style={{ borderColor: BORDER }} className="border rounded-lg px-2 py-1.5 text-sm" />
      </div>
      <button onClick={add} style={{ background: TEAL, color: "#fff" }} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm">
        <Plus size={14} /> Adicionar conta
      </button>

      <div className="space-y-1">
        {contas.length === 0 && <div className="text-xs" style={{ color: MUTED }}>Sem contas registadas.</div>}
        {contas.map((c) => {
          const paga = c.estado === "paga";
          const dias = c.vencimento ? daysUntil(String(c.vencimento).slice(0, 10)) : null;
          const atrasada = !paga && dias !== null && dias < 0;
          return (
            <div key={c.id} style={{ background: CARD, borderColor: atrasada ? BRICK : BORDER, opacity: paga ? 0.6 : 1 }} className="border rounded-lg px-2.5 py-1.5 text-xs flex items-center justify-between gap-2 flex-wrap">
              <span>
                <b>{c.descricao}</b> · {c.categoria} · {fmtMT(c.valor)}
                {c.vencimento ? " · vence " + new Date(c.vencimento).toLocaleDateString("pt-PT") : ""}
                {atrasada && <span style={{ color: BRICK }} className="font-semibold"> · ATRASADA</span>}
                {paga && <span style={{ color: GREEN }} className="font-semibold"> · PAGA</span>}
              </span>
              <span className="flex gap-2">
                {!paga && (
                  <button onClick={async () => { if (await confirmar({ title: "Marcar como paga?", message: `Confirma o pagamento de "${c.descricao}"? Será registada uma saída de caixa.`, confirmLabel: "Pagar" })) setStore(await api.pagarConta(c.id)); }} style={{ color: GREEN }} className="font-semibold">
                    Marcar paga
                  </button>
                )}
                <button onClick={async () => { if (await confirmar({ title: "Apagar conta?", message: `Vai apagar "${c.descricao}".`, confirmLabel: "Apagar", danger: true })) setStore(await api.deleteConta(c.id)); }}>
                  <X size={13} style={{ color: BRICK }} />
                </button>
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
