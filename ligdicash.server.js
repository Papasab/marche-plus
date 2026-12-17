import { createClient } from "@supabase/supabase-js";

const API_BASE_URL = "https://app.ligdicash.com/pay/v01/redirect/checkout-invoice";

export function createPaymentsAdminClient() {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceRoleKey) throw new Error("Service de paiement non configuré côté serveur");
  return createClient(url, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
}

export function getLigdiCashConfig() {
  const apiKey = process.env.LIGDICASH_API_KEY;
  const apiToken = process.env.LIGDICASH_API_TOKEN;
  const appUrl = process.env.APP_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "");
  if (!apiKey || !apiToken || !appUrl) throw new Error("LigdiCash n’est pas configuré côté serveur");

  let baseUrl;
  try {
    baseUrl = new URL(appUrl).origin;
  } catch {
    throw new Error("APP_URL doit être une URL publique valide");
  }

  return {
    apiKey,
    apiToken,
    appUrl: baseUrl,
    callbackUrl: process.env.LIGDICASH_CALLBACK_URL || `${baseUrl}/api/ligdicash-callback`,
  };
}

function ligdiHeaders(config, includeContentType = false) {
  return {
    Apikey: config.apiKey,
    Authorization: `Bearer ${config.apiToken}`,
    Accept: "application/json",
    ...(includeContentType ? { "Content-Type": "application/json" } : {}),
  };
}

export async function createLigdiCashInvoice({ config, transactionId, amount, items, customer, description }) {
  const response = await fetch(`${API_BASE_URL}/create`, {
    method: "POST",
    headers: ligdiHeaders(config, true),
    signal: AbortSignal.timeout(20000),
    body: JSON.stringify({
      commande: {
        invoice: {
          items: items.map(item => ({
            name: item.nom,
            description: item.nom,
            quantity: item.qty,
            unit_price: item.prix,
            total_price: item.prix * item.qty,
          })),
          total_amount: amount,
          devise: "XOF",
          description,
          customer: "",
          customer_firstname: customer.firstName,
          customer_lastname: customer.lastName,
          customer_email: customer.email,
          external_id: "",
          otp: "",
        },
        store: { name: "Marché+", website_url: config.appUrl },
        actions: {
          cancel_url: `${config.appUrl}/?paiement=${encodeURIComponent(transactionId)}&annule=1`,
          return_url: `${config.appUrl}/?paiement=${encodeURIComponent(transactionId)}`,
          callback_url: config.callbackUrl,
        },
        custom_data: { transaction_id: transactionId },
      },
    }),
  });

  const data = await response.json().catch(() => null);
  if (!response.ok || data?.response_code !== "00" || !data.token || !data.response_text) {
    throw new Error(data?.response_text || "Impossible de créer la facture LigdiCash");
  }
  const paymentUrl = new URL(data.response_text);
  if (paymentUrl.protocol !== "https:" || paymentUrl.hostname !== "app.ligdicash.com") {
    throw new Error("LigdiCash a retourné une URL de paiement invalide");
  }
  return { token: data.token, paymentUrl: paymentUrl.href };
}

export async function syncLigdiCashPayment(admin, payment) {
  if (payment.status !== "pending" || !payment.token) return payment;

  const config = getLigdiCashConfig();
  const url = new URL(`${API_BASE_URL}/confirm`);
  url.searchParams.set("invoiceToken", payment.token);
  const response = await fetch(url, {
    headers: ligdiHeaders(config),
    signal: AbortSignal.timeout(15000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.response_code !== "00") {
    throw new Error("Impossible de confirmer le paiement auprès de LigdiCash");
  }

  const confirmedAmount = Number(result.amount ?? result.montant);
  if (!Number.isFinite(confirmedAmount) || confirmedAmount !== Number(payment.amount)) {
    throw new Error("Le montant confirmé par LigdiCash ne correspond pas à la commande");
  }
  if (!["pending", "completed", "notcompleted"].includes(result.status)) {
    throw new Error("Statut de paiement LigdiCash inconnu");
  }
  if (result.status === "pending") return payment;

  const isPaid = result.status === "completed";
  const orderPaymentLabel = isPaid ? "LigdiCash - payé" : "LigdiCash - échec";
  const { error: ordersError } = await admin.from("commandes")
    .update({ paiement: orderPaymentLabel, status: isPaid ? "En cours" : "Annulé" })
    .in("id", payment.order_ids);
  if (ordersError) throw new Error("Impossible de mettre à jour les commandes après confirmation");

  const { data: updatedPayment, error: paymentError } = await admin.from("paiements_ligdicash")
    .update({ status: result.status, updated_at: new Date().toISOString() })
    .eq("transaction_id", payment.transaction_id)
    .eq("status", "pending")
    .select("transaction_id, user_id, order_ids, amount, status, token, created_at, updated_at")
    .maybeSingle();
  if (paymentError) throw new Error("Impossible d’enregistrer le statut du paiement");
  if (updatedPayment) return updatedPayment;

  const { data: latestPayment, error: latestError } = await admin.from("paiements_ligdicash")
    .select("transaction_id, user_id, order_ids, amount, status, token, created_at, updated_at")
    .eq("transaction_id", payment.transaction_id)
    .single();
  if (latestError) throw new Error("Impossible de relire le paiement confirmé");
  return latestPayment;
}

export function extractLigdiCashTransactionId(payload) {
  let customData = payload?.custom_data;
  if (typeof customData === "string") {
    try { customData = JSON.parse(customData); } catch { return null; }
  }
  if (!Array.isArray(customData)) return null;
  const entry = customData.find(item => item?.keyof_customdata === "transaction_id");
  return typeof entry?.valueof_customdata === "string" ? entry.valueof_customdata : null;
}