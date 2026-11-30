import jwt from "jsonwebtoken";
import "dotenv/config";

if (!process.env.JWT_SECRET) {
  console.error("JWT_SECRET não está definida. Copie server/.env.example para server/.env e preencha.");
  process.exit(1);
}

const SECRET = process.env.JWT_SECRET;
if (SECRET.length < 32) {
  console.warn("[SEGURANÇA] JWT_SECRET tem menos de 32 caracteres — use um segredo longo e aleatório.");
}

// Algoritmo fixo: impede ataques de troca de algoritmo ("alg: none" / confusão de chaves).
export function signToken(payload, expiresIn = "2h") {
  return jwt.sign(payload, SECRET, { expiresIn, algorithm: "HS256" });
}

export function verifyToken(token) {
  return jwt.verify(token, SECRET, { algorithms: ["HS256"] });
}
