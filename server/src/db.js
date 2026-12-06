import pg from "pg";
import "dotenv/config";

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL não está definida. Copie server/.env.example para server/.env e preencha.");
  process.exit(1);
}

// SSL com validação total do certificado (equivale a sslmode=verify-full): impede
// que alguém se faça passar pelo servidor da base de dados. O sslmode é retirado do
// URL para que esta configuração seja sempre a que vale, seja qual for o valor
// definido no Render/.env.
const isLocal = /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL);
const connectionString = process.env.DATABASE_URL.replace(/([?&])sslmode=[^&]*&?/, "$1").replace(/[?&]$/, "");

export const pool = new Pool({
  connectionString,
  ssl: isLocal ? false : { rejectUnauthorized: true },
});

// A Neon (tier grátis) fecha ligações ociosas. Sem este listener, o evento "error"
// de um cliente ocioso derrubaria o processo inteiro. Apenas registamos — o pool
// descarta a ligação partida e abre outra no próximo pedido.
pool.on("error", (err) => {
  console.error("Aviso: ligação do pool caiu (será reaberta no próximo pedido):", err.message);
});

export const query = (text, params) => pool.query(text, params);

export async function withTransaction(fn) {
  const client = await pool.connect();
  let rollbackFailed = false;
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    // Se o ROLLBACK falhar (ligação caída), não mascara o erro original e descarta o cliente do pool.
    try { await client.query("ROLLBACK"); } catch { rollbackFailed = true; }
    throw err;
  } finally {
    client.release(rollbackFailed);
  }
}
