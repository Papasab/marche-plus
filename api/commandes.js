import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { createLigdiCashInvoice, createPaymentsAdminClient, getLigdiCashConfig, syncLigdiCashPayment } from "../ligdicash.server.js";

export default async function handler(request, response) {
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    return response.status(405).json({ error: "Méthode non autorisée" });
  }

  const authorization = request.headers.authorization || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!token) return response.status(401).json({ error: "Authentification requise" });

  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_KEY;
  if (!supabaseUrl || !supabaseKey) {
    return response.status(500).json({ error: "Service de commande non configuré" });
  }

  const supabase = createClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data: { user }, error: authError } = await supabase.auth.getUser(token);
  if (authError || !user) return response.status(401).json({ error: "Session invalide" });

  const body = request.body || {};
  if (body.action === "payment-status") {
    if (typeof body.transactionId !== "string" || !body.transactionId.startsWith("PAY-")) {
      return response.status(400).json({ error: "Référence de paiement invalide" });
    }
    try {
      const admin = createPaymentsAdminClient();
      const { data: payment, error } = await admin.from("paiements_ligdicash")
        .select("transaction_id, user_id, order_ids, amount, status, token, created_at, updated_at")
        .eq("transaction_id", body.transactionId)
        .eq("user_id", user.id)
        .maybeSingle();
      if (error) throw new Error("Impossible de lire le paiement");
      if (!payment) return response.status(404).json({ error: "Paiement introuvable" });
      const currentPayment = payment.status === "pending" ? await syncLigdiCashPayment(admin, payment) : payment;
      return response.status(200).json({ transactionId: currentPayment.transaction_id, status: currentPayment.status });
    } catch (error) {
      console.error("LigdiCash status check failed:", error.message);
      return response.status(503).json({ error: "Impossible de vérifier le paiement pour le moment" });
    }
  }

  if (body.action === "get") {
    if (typeof body.id !== "string" || !body.id.startsWith("CMD-")) {
      return response.status(400).json({ error: "Numéro de commande invalide" });
    }
    const { data, error } = await supabase.from("commandes").select("*").eq("id", body.id).eq("user_id", user.id).maybeSingle();
    if (error) return response.status(500).json({ error: "Impossible de charger cette commande" });
    if (!data) return response.status(404).json({ error: "Commande introuvable" });
    return response.status(200).json({ order: data });
  }

  if (body.action === "cancel") {
    if (typeof body.id !== "string" || !body.id.startsWith("CMD-")) {
      return response.status(400).json({ error: "Numéro de commande invalide" });
    }
    const { data, error } = await supabase.from("commandes").update({ status: "Annulé" })
      .eq("id", body.id).eq("user_id", user.id).eq("status", "En cours").select("id").maybeSingle();
    if (error) return response.status(500).json({ error: "Impossible d’annuler cette commande" });
    if (!data) return response.status(409).json({ error: "Cette commande ne peut plus être annulée" });
    return response.status(200).json({ success: true });
  }

  const isLigdiCashPayment = body.action === "create-ligdicash";
  if (body.action !== "create" && !isLigdiCashPayment) return response.status(400).json({ error: "Action invalide" });

  let ligdiConfig;
  let paymentsAdmin;
  if (isLigdiCashPayment) {
    try {
      ligdiConfig = getLigdiCashConfig();
      paymentsAdmin = createPaymentsAdminClient();
    } catch (error) {
      return response.status(503).json({ error: error.message });
    }
  }

  const { name, phone, address, items, promoCode } = body;
  if (typeof name !== "string" || !name.trim() || name.length > 120 ||
      typeof phone !== "string" || !phone.trim() || phone.length > 40 ||
      typeof address !== "string" || !address.trim() || address.length > 500) {
    return response.status(400).json({ error: "Informations de livraison invalides" });
  }
  if (!Array.isArray(items) || items.length === 0 || items.length > 100) {
    return response.status(400).json({ error: "Panier invalide" });
  }

  const quantities = new Map();
  for (const item of items) {
    const id = String(item?.id ?? "");
    const quantity = Number(item?.quantity);
    if (!id || !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
      return response.status(400).json({ error: "Produit ou quantité invalide" });
    }
    quantities.set(id, (quantities.get(id) || 0) + quantity);
  }

  const { data: products, error: productsError } = await supabase.from("produits")
    .select("id, name, price, stock, vendeur_id")
    .in("id", [...quantities.keys()]);
  if (productsError) return response.status(500).json({ error: "Impossible de vérifier les produits" });
  if (!products || products.length !== quantities.size) {
    return response.status(409).json({ error: "Un ou plusieurs produits ne sont plus disponibles" });
  }

  const now = new Date().toISOString();
  const { data: activeSales, error: salesError } = await supabase.from("flash_sales")
    .select("produit_id, reduction")
    .eq("actif", true)
    .lte("date_debut", now)
    .gt("date_fin", now)
    .in("produit_id", products.map(product => product.id));
  if (salesError) return response.status(500).json({ error: "Impossible de vérifier les ventes flash" });
  const saleDiscounts = new Map();
  for (const sale of activeSales || []) {
    const reduction = Number(sale.reduction);
    if (Number.isFinite(reduction) && reduction > 0 && reduction <= 100) {
      const key = String(sale.produit_id);
      saleDiscounts.set(key, Math.max(saleDiscounts.get(key) || 0, reduction));
    }
  }

  const groups = new Map();
  for (const product of products) {
    const quantity = quantities.get(String(product.id));
    const basePrice = Number(product.price);
    const stock = Number(product.stock);
    if (!Number.isFinite(basePrice) || basePrice < 0 || !Number.isInteger(stock) || quantity > stock) {
      return response.status(409).json({ error: `Stock insuffisant pour ${product.name}` });
    }
    const saleDiscount = saleDiscounts.get(String(product.id)) || 0;
    const price = Math.round(basePrice * (100 - saleDiscount) / 100);
    const key = product.vendeur_id == null ? "admin" : String(product.vendeur_id);
    const group = groups.get(key) || { vendeur_id: product.vendeur_id ?? null, lines: [], subtotal: 0, count: 0 };
    group.lines.push({ id: product.id, nom: product.name, qty: quantity, prix: price });
    group.subtotal += price * quantity;
    group.count += quantity;
    groups.set(key, group);
  }

  const normalizedPromo = typeof promoCode === "string" ? promoCode.trim().toUpperCase() : "";
  let discountRate = 0;
  if (normalizedPromo) {
    const { data: promo, error: promoError } = await supabase.from("codes_promo")
      .select("reduction")
      .eq("code", normalizedPromo)
      .eq("actif", true)
      .limit(1)
      .maybeSingle();
    if (promoError) return response.status(500).json({ error: "Impossible de vérifier le code promo" });
    discountRate = Number(promo?.reduction);
    if (!promo || !Number.isFinite(discountRate) || discountRate <= 0 || discountRate > 100) {
      return response.status(400).json({ error: "Code promo invalide" });
    }
  }

  const ordersToInsert = [...groups.values()].map(group => {
    const total = group.subtotal - Math.round(group.subtotal * discountRate / 100);
    return {
      id: `CMD-${randomUUID()}`,
      date: new Date().toISOString().slice(0, 10),
      status: isLigdiCashPayment ? "En attente de paiement" : "En cours",
      total,
      items: group.count,
      client_nom: name.trim(),
      client_telephone: phone.trim(),
      client_adresse: address.trim(),
      paiement: isLigdiCashPayment ? "LigdiCash - en attente" : "À la livraison",
      produits: JSON.stringify(group.lines),
      user_id: user.id,
      vendeur_id: group.vendeur_id,
    };
  });
  const { data: createdOrders, error: insertError } = await supabase.from("commandes").insert(ordersToInsert).select();
  if (insertError) return response.status(500).json({ error: "Impossible d’enregistrer la commande. Vérifiez les règles Supabase." });

  if (!isLigdiCashPayment) return response.status(201).json({ orders: createdOrders });

  const transactionId = `PAY-${randomUUID()}`;
  const orderIds = createdOrders.map(order => order.id);
  const amount = createdOrders.reduce((sum, order) => sum + Number(order.total || 0), 0);
  const invoiceItems = createdOrders.flatMap(order => JSON.parse(order.produits || "[]"));
  const { error: paymentInsertError } = await paymentsAdmin.from("paiements_ligdicash").insert({
    transaction_id: transactionId,
    user_id: user.id,
    order_ids: orderIds,
    amount,
    currency: "XOF",
    status: "pending",
  });
  if (paymentInsertError) {
    await supabase.from("commandes").delete().in("id", orderIds).eq("user_id", user.id);
    return response.status(500).json({ error: "Impossible de préparer le paiement. Vérifiez la migration Supabase LigdiCash." });
  }

  const nameParts = name.trim().split(/\s+/);
  const customer = {
    firstName: nameParts.shift() || "Client",
    lastName: nameParts.join(" ") || "Marché+",
    email: user.email || "",
  };
  let invoice;
  try {
    invoice = await createLigdiCashInvoice({
      config: ligdiConfig,
      transactionId,
      amount,
      items: invoiceItems,
      customer,
      description: `Commande Marché+ ${transactionId}`,
    });
  } catch (error) {
    await paymentsAdmin.from("paiements_ligdicash").update({ status: "notcompleted", updated_at: new Date().toISOString() }).eq("transaction_id", transactionId);
    await supabase.from("commandes").update({ status: "Annulé", paiement: "LigdiCash - échec" }).in("id", orderIds).eq("user_id", user.id);
    console.error("LigdiCash invoice creation failed:", error.message);
    return response.status(502).json({ error: "LigdiCash n’a pas pu créer la demande de paiement." });
  }

  const { error: tokenUpdateError } = await paymentsAdmin.from("paiements_ligdicash")
    .update({ token: invoice.token, updated_at: new Date().toISOString() })
    .eq("transaction_id", transactionId);
  if (tokenUpdateError) {
    console.error("LigdiCash token persistence failed:", tokenUpdateError.message);
    await paymentsAdmin.from("paiements_ligdicash").update({ status: "notcompleted", updated_at: new Date().toISOString() }).eq("transaction_id", transactionId);
    await supabase.from("commandes").update({ status: "Annulé", paiement: "LigdiCash - échec" }).in("id", orderIds).eq("user_id", user.id);
    return response.status(503).json({ error: "Le paiement a été créé mais n’a pas pu être préparé. Contactez Marché+." });
  }

  return response.status(201).json({ orders: createdOrders, transactionId, paymentUrl: invoice.paymentUrl });
}