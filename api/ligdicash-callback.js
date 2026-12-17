import { createPaymentsAdminClient, extractLigdiCashTransactionId, syncLigdiCashPayment } from "../ligdicash.server.js";

function normalizePayload(body) {
  if (body && typeof body === "object") return body;
  if (typeof body !== "string") return null;
  try { return JSON.parse(body); } catch {
    const form = new URLSearchParams(body);
    const payload = Object.fromEntries(form.entries());
    if (typeof payload.custom_data === "string") {
      try { payload.custom_data = JSON.parse(payload.custom_data); } catch { return null; }
    }
    return payload;
  }
}

export default async function handler(request, response) {
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    return response.status(405).json({ error: "Méthode non autorisée" });
  }

  const payload = normalizePayload(request.body);
  const transactionId = extractLigdiCashTransactionId(payload);
  if (!transactionId) return response.status(200).json({ ok: true });

  try {
    const admin = createPaymentsAdminClient();
    const { data: payment, error } = await admin.from("paiements_ligdicash")
      .select("transaction_id, user_id, order_ids, amount, status, token, created_at, updated_at")
      .eq("transaction_id", transactionId)
      .maybeSingle();
    if (error || !payment || payment.status !== "pending" || !payment.token) {
      return response.status(200).json({ ok: true });
    }
    await syncLigdiCashPayment(admin, payment);
    return response.status(200).json({ ok: true });
  } catch (error) {
    console.error("LigdiCash callback verification failed:", error.message);
    return response.status(503).json({ ok: false });
  }
}