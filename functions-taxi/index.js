/* =============================================================================
   YouTaxi — Cloud Functions (codebase "taxi", region europe-west1)
   Ödəniş provayderi: Epoint (epoint.az)

   Funksiyalar:
     taxiCardRegister   — kart əlavə et (müştəri/sürücü) → Epoint təhlükəsiz səhifəsi
     taxiPackagePay     — həftəlik paket ödənişi (balansdan / saxlanmış kartdan / yeni kartla)
     taxiTopup          — sürücü balansını kartla artırır
     taxiChargeRide     — admin: uğursuz onlayn gediş ödənişini yenidən cəhd edir
     taxiPayout         — admin: pul çıxarma sorğusunu Epoint ilə sürücünün kartına köçürür
     epointCallback     — Epoint nəticə bildirişi (result_url)
     taxiOnRideUpdate   — səfər bitəndə: onlayn kartdan ödəniş + promo kompensasiyası
     taxiDaily          — hər gün: paketi bitən sürücüləri balansdan avtomatik yeniləyir, xəttdən çıxarır

   Biznes modeli: müştərinin ödədiyi pul 100% sürücüyə gedir (komissiya 0%).
   Şirkətin gəliri — hər sürücüdən həftəlik paket haqqı (settings/taxi.weeklyFee, defolt 10 AZN).

   Quraşdırma (bir dəfə):
     firebase functions:secrets:set EPOINT_PUBLIC_KEY
     firebase functions:secrets:set EPOINT_PRIVATE_KEY
     firebase deploy --only functions:taxi
   Epoint kabinetində "Result URL": https://europe-west1-bkaugo.cloudfunctions.net/epointCallback
   ============================================================================= */
const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { onDocumentUpdated } = require("firebase-functions/v2/firestore");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { defineSecret } = require("firebase-functions/params");
const { setGlobalOptions, logger } = require("firebase-functions/v2");
const admin = require("firebase-admin");
const crypto = require("crypto");

admin.initializeApp();
const db = admin.firestore();
setGlobalOptions({ region: "europe-west1", maxInstances: 10 });

const EP_PUB = defineSecret("EPOINT_PUBLIC_KEY");
const EP_PRIV = defineSecret("EPOINT_PRIVATE_KEY");
const SECRETS = [EP_PUB, EP_PRIV];
const EP_API = "https://epoint.az/api/1/";
const DAY = 86400000, WEEK = 7 * DAY;
let PKG_DAYS = 30; // paket müddəti (settings/taxi.pkgDays), "weeks" sahəsi = neçə dövr ödənilib
const CUSTOMER_URL = "https://seymur048ibrahimov-wq.github.io/youtaxi/";
const DRIVER_URL = "https://seymur048ibrahimov-wq.github.io/yousurucu/";
const r2 = (n) => Math.round((+n || 0) * 100) / 100;

/* ---------------- Epoint köməkçiləri ---------------- */
// signature = base64( sha1_raw( private_key + data + private_key ) ),  data = base64(json)
const sign = (data) => crypto.createHash("sha1").update(EP_PRIV.value() + data + EP_PRIV.value()).digest("base64");
async function epoint(endpoint, params) {
  const data = Buffer.from(JSON.stringify({ public_key: EP_PUB.value(), language: "az", ...params })).toString("base64");
  const res = await fetch(EP_API + endpoint, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ data, signature: sign(data) }) });
  const txt = await res.text(); let j; try { j = JSON.parse(txt); } catch (e) { j = { status: "error", message: txt.slice(0, 200) }; }
  logger.info("epoint", endpoint, params.order_id || "", j.status, j.message || "");
  return j;
}
const epOk = (j) => j && (j.status === "success" || j.status === "new");
const safeBack = (u, def) => { try { const x = new URL(String(u || "")); return (x.hostname.endsWith("github.io") || x.hostname === "localhost" || x.hostname.endsWith("youtaxi.az")) ? x.origin + x.pathname : def; } catch (e) { return def; } };
const withQ = (u, q) => u + (u.includes("?") ? "&" : "?") + q;

/* ---------------- Ümumi köməkçilər ---------------- */
const need = (req) => { if (!req.auth) throw new HttpsError("unauthenticated", "Daxil olun"); return req.auth.uid; };
async function isAdmin(uid) { const d = await db.doc("admins/" + uid).get(); return d.exists && d.data().active !== false; }
async function needAdmin(req) { const uid = need(req); if (!(await isAdmin(uid))) throw new HttpsError("permission-denied", "Yalnız admin"); return uid; }
async function settings() { const d = await db.doc("settings/taxi").get(); const o = { pkgFee: 42, pkgDays: 30, wdFeeAmt: 1, wdFeePer: 40, cardPayments: false, minWithdraw: 5, ...(d.exists ? d.data() : {}) }; PKG_DAYS = Math.max(1, +o.pkgDays || 30); return o; }
const wdFee = (s, a) => r2((+a || 0) / Math.max(1, +s.wdFeePer || 40) * (+s.wdFeeAmt || 0));
function needCards(s) { if (!s.cardPayments) throw new HttpsError("failed-precondition", "Onlayn kart ödənişi hələ aktiv deyil"); }

// Balans əməliyyatı (tranzaksiya daxilində çağırılır)
function walletTx(tx, wSnap, uid, amount, type, note, extra) {
  const bal = wSnap.exists ? +wSnap.data().balance || 0 : 0, nb = r2(bal + amount);
  tx.set(db.doc("taxiWallets/" + uid), { uid, balance: nb, updatedAtMs: Date.now() }, { merge: true });
  tx.set(db.collection("taxiWalletTx").doc(), { uid, amount: r2(amount), type, note: note || "", balanceAfter: nb, by: "system", createdAtMs: Date.now(), ...(extra || {}) });
  return nb;
}
// Paketi N həftə uzadır
function extendPkg(tx, profSnap, uid, weeks) {
  const until = Math.max(+(profSnap.exists && profSnap.data().paidUntilMs) || 0, Date.now()) + weeks * PKG_DAYS * DAY;
  tx.set(db.doc("taxiDriverProfiles/" + uid), { paidUntilMs: until, lastPaidAtMs: Date.now() }, { merge: true });
  return until;
}

/* =============================================================================
   1) Kart əlavə et
   ============================================================================= */
exports.taxiCardRegister = onCall({ secrets: SECRETS }, async (req) => {
  const uid = need(req), s = await settings(); needCards(s);
  const role = req.data && req.data.role === "driver" ? "driver" : "customer";
  const back = safeBack(req.data && req.data.back, role === "driver" ? DRIVER_URL : CUSTOMER_URL);
  // refund=1 — kart həm ödəniş, həm də pul köçürmək (payout) üçün istifadə oluna bilər (sürücü üçün lazımdır)
  const j = await epoint("card-registration", { refund: role === "driver" ? 1 : 0, description: role === "driver" ? "YouTaxi Sürücü — kart əlavəsi" : "YouTaxi — kart əlavəsi", success_redirect_url: withQ(back, "pay=ok"), error_redirect_url: withQ(back, "pay=fail") });
  if (!epOk(j) || !j.redirect_url || !j.card_id) throw new HttpsError("unavailable", j.message || "Bank cavab vermədi");
  await db.doc("taxiCards/" + j.card_id).set({ uid, role, status: "pending", createdAtMs: Date.now() });
  return { url: j.redirect_url };
});

/* =============================================================================
   2) Həftəlik paket ödənişi
      method: "wallet" — balansdan; "card" + cardId — saxlanmış kartdan; "card" — yeni kartla səhifə
   ============================================================================= */
exports.taxiPackagePay = onCall({ secrets: SECRETS }, async (req) => {
  const uid = need(req), s = await settings(), fee = r2(s.pkgFee || 42), weeks = Math.max(1, Math.min(12, parseInt(req.data && req.data.weeks) || 1)), amount = r2(fee * weeks);
  const prof = await db.doc("taxiDriverProfiles/" + uid).get();
  if (!prof.exists || !prof.data().approved) throw new HttpsError("failed-precondition", "Profil hələ təsdiqlənməyib");
  const method = req.data && req.data.method;

  if (method === "wallet") {
    const until = await db.runTransaction(async (tx) => {
      const w = await tx.get(db.doc("taxiWallets/" + uid)), p = await tx.get(db.doc("taxiDriverProfiles/" + uid));
      if ((w.exists ? +w.data().balance || 0 : 0) < amount) throw new HttpsError("failed-precondition", `Balans kifayət etmir (${amount.toFixed(2)} ₼ lazımdır)`);
      walletTx(tx, w, uid, -amount, "weekly_fee", `${weeks} aylıq paket · balansdan`, { method: "wallet", weeks });
      return extendPkg(tx, p, uid, weeks);
    });
    return { ok: true, paidUntilMs: until };
  }

  needCards(s);
  const orderId = `pkg_${uid}_${weeks}_${Date.now()}`, back = safeBack(req.data && req.data.back, DRIVER_URL);
  await db.doc("taxiPayments/" + orderId).set({ uid, kind: "package", weeks, amount, status: "new", createdAtMs: Date.now() });
  const cardId = req.data && req.data.cardId;
  if (cardId) {
    const c = await db.doc("taxiCards/" + cardId).get();
    if (!c.exists || c.data().uid !== uid || c.data().status !== "active") throw new HttpsError("not-found", "Kart tapılmadı");
    const j = await epoint("execute-pay", { card_id: cardId, order_id: orderId, amount, currency: "AZN", description: `YouTaxi paket ${weeks} ay` });
    if (j.status !== "success") { await db.doc("taxiPayments/" + orderId).update({ status: "failed", message: j.message || "" }); throw new HttpsError("aborted", j.message || "Ödəniş alınmadı"); }
    await settlePayment(orderId, { status: "success", transaction: j.transaction, amount });
    return { ok: true };
  }
  const j = await epoint("request", { order_id: orderId, amount, currency: "AZN", description: `YouTaxi paket ${weeks} ay`, success_redirect_url: withQ(back, "pay=ok"), error_redirect_url: withQ(back, "pay=fail") });
  if (!epOk(j) || !j.redirect_url) throw new HttpsError("unavailable", j.message || "Bank cavab vermədi");
  return { url: j.redirect_url };
});

/* =============================================================================
   3) Balansı kartla artır
   ============================================================================= */
exports.taxiTopup = onCall({ secrets: SECRETS }, async (req) => {
  const uid = need(req), s = await settings(); needCards(s);
  const amount = r2(req.data && req.data.amount);
  if (!(amount >= 1 && amount <= 500)) throw new HttpsError("invalid-argument", "Məbləğ 1–500 ₼ olmalıdır");
  const orderId = `top_${uid}_${Date.now()}`, back = safeBack(req.data && req.data.back, DRIVER_URL);
  await db.doc("taxiPayments/" + orderId).set({ uid, kind: "topup", amount, status: "new", createdAtMs: Date.now() });
  const j = await epoint("request", { order_id: orderId, amount, currency: "AZN", description: "YouTaxi balans artırılması", success_redirect_url: withQ(back, "pay=ok"), error_redirect_url: withQ(back, "pay=fail") });
  if (!epOk(j) || !j.redirect_url) throw new HttpsError("unavailable", j.message || "Bank cavab vermədi");
  return { url: j.redirect_url };
});

/* Ödəniş uğurlu olanda (callback və ya birbaşa execute-pay) — idempotent */
async function settlePayment(orderId, p) {
  const ref = db.doc("taxiPayments/" + orderId);
  await db.runTransaction(async (tx) => {
    const pay = await tx.get(ref); if (!pay.exists) return; const v = pay.data();
    if (v.status === "success") return; // artıq işlənib
    if (p.status !== "success") { tx.update(ref, { status: "failed", message: p.message || "", updatedAtMs: Date.now() }); return; }
    if (p.amount != null && Math.abs(r2(p.amount) - r2(v.amount)) > 0.009) { tx.update(ref, { status: "mismatch", got: p.amount, updatedAtMs: Date.now() }); return; }
    if (v.kind === "package") {
      const pr = await tx.get(db.doc("taxiDriverProfiles/" + v.uid));
      const until = extendPkg(tx, pr, v.uid, v.weeks || 1);
      tx.set(db.collection("taxiWalletTx").doc(), { uid: v.uid, amount: -r2(v.amount), type: "weekly_fee", method: "card", weeks: v.weeks || 1, note: `${v.weeks || 1} aylıq paket · kartla`, by: "epoint", transaction: p.transaction || "", createdAtMs: Date.now(), cashOnly: true });
      tx.update(ref, { status: "success", transaction: p.transaction || "", paidUntilMs: until, updatedAtMs: Date.now() });
    } else if (v.kind === "topup") {
      const w = await tx.get(db.doc("taxiWallets/" + v.uid));
      walletTx(tx, w, v.uid, +v.amount, "topup", "Kartla artırma", { transaction: p.transaction || "" });
      tx.update(ref, { status: "success", transaction: p.transaction || "", updatedAtMs: Date.now() });
    } else if (v.kind === "ride") {
      const rideRef = db.doc("taxiRides/" + v.rideId), ride = await tx.get(rideRef); if (!ride.exists) return;
      const r = ride.data();
      if (r.payStatus !== "paid" && r.driverId) { const w = await tx.get(db.doc("taxiWallets/" + r.driverId)); walletTx(tx, w, r.driverId, +v.amount, "ride_pay", "Onlayn ödəniş · səfər", { rideId: v.rideId, transaction: p.transaction || "" }); }
      tx.update(rideRef, { payStatus: "paid", paidAtMs: Date.now(), payTransaction: p.transaction || "" });
      tx.update(ref, { status: "success", transaction: p.transaction || "", updatedAtMs: Date.now() });
    }
  });
}

/* =============================================================================
   4) Epoint callback (result_url)
   ============================================================================= */
exports.epointCallback = onRequest({ secrets: SECRETS, cors: false }, async (req, res) => {
  try {
    const data = String((req.body && req.body.data) || ""), sig = String((req.body && req.body.signature) || "");
    if (!data || sign(data) !== sig) { logger.warn("epoint: imza səhvdir"); return res.status(400).send("bad signature"); }
    const j = JSON.parse(Buffer.from(data, "base64").toString("utf8"));
    logger.info("epoint callback", j.order_id || j.card_id, j.status, j.operation_code);
    // 001 — kart qeydiyyatı
    if (j.operation_code === "001" || (j.card_id && !j.order_id)) {
      const ref = db.doc("taxiCards/" + j.card_id), c = await ref.get();
      if (c.exists) {
        if (j.status === "success") { const mask = String(j.card_mask || ""); await ref.update({ status: "active", mask, last4: mask.replace(/\D/g, "").slice(-4), cardName: j.card_name || "", activatedAtMs: Date.now() }); }
        else await ref.update({ status: "failed", message: j.message || "" });
      }
      return res.send("OK");
    }
    if (j.order_id) await settlePayment(String(j.order_id), { status: j.status, transaction: j.transaction || j.bank_transaction || "", amount: j.amount != null ? +j.amount : null, message: j.message || "" });
    res.send("OK");
  } catch (e) { logger.error("epointCallback", e); res.status(500).send("error"); }
});

/* =============================================================================
   5) Səfər yenilənəndə: bitəndə kartdan ödəniş + promo kompensasiyası
   ============================================================================= */
async function chargeRide(rideId) {
  const ride = await db.doc("taxiRides/" + rideId).get(); if (!ride.exists) return { ok: false };
  const r = ride.data(); if (r.pay !== "online" || r.payStatus === "paid" || !r.payCardId) return { ok: false, skip: true };
  const amount = r2(r.finalPrice != null ? r.finalPrice : r.price);
  if (amount <= 0) { await ride.ref.update({ payStatus: "paid", paidAtMs: Date.now() }); return { ok: true }; }
  const card = await db.doc("taxiCards/" + r.payCardId).get();
  if (!card.exists || card.data().uid !== r.uid || card.data().status !== "active") { await ride.ref.update({ payStatus: "failed", payError: "Kart aktiv deyil" }); return { ok: false }; }
  const orderId = `ride_${rideId}_${Date.now()}`;
  await db.doc("taxiPayments/" + orderId).set({ uid: r.uid, kind: "ride", rideId, amount, status: "new", createdAtMs: Date.now() });
  const j = await epoint("execute-pay", { card_id: r.payCardId, order_id: orderId, amount, currency: "AZN", description: "YouTaxi səfər" });
  if (j.status === "success") { await settlePayment(orderId, { status: "success", transaction: j.transaction, amount }); return { ok: true }; }
  await db.doc("taxiPayments/" + orderId).update({ status: "failed", message: j.message || "" });
  await ride.ref.update({ payStatus: "failed", payError: j.message || "Ödəniş alınmadı" });
  return { ok: false, message: j.message };
}
async function promoCompensate(rideId) {
  await db.runTransaction(async (tx) => {
    const ref = db.doc("taxiRides/" + rideId), s = await tx.get(ref); if (!s.exists) return; const r = s.data();
    const amt = r2(r.promoComp || r.promoDiscount || 0);
    if (r.status !== "completed" || !r.driverId || amt <= 0 || r.promoPaid) return;
    // saxtakarlığa qarşı: kod həqiqətən bu müştəri tərəfindən istifadə edilib və limit daxilindədir
    const pr = r.promo ? await tx.get(db.doc("taxiPromos/" + r.promo)) : null, p = pr && pr.exists ? pr.data() : null;
    if (!p || !(p.usedBy && p.usedBy[r.uid]) || (p.maxAzn && amt > p.maxAzn + 0.01)) { tx.update(ref, { promoPaid: false, promoFlag: "yoxlanmalıdır" }); return; }
    const w = await tx.get(db.doc("taxiWallets/" + r.driverId));
    walletTx(tx, w, r.driverId, amt, "promo_comp", "Promo " + r.promo + " — şirkət ödədi", { rideId, campaignId: r.campaignId || "" });
    tx.update(ref, { promoPaid: true, promoPaidAtMs: Date.now() });
  });
}
exports.taxiOnRideUpdate = onDocumentUpdated({ document: "taxiRides/{id}", secrets: SECRETS }, async (ev) => {
  const a = ev.data.before.data(), b = ev.data.after.data(), id = ev.params.id;
  if (a.status === b.status || b.status !== "completed") return;
  try { await promoCompensate(id); } catch (e) { logger.error("promo", id, e); }
  if (b.pay === "online") {
    const s = await settings();
    if (s.cardPayments) { try { await chargeRide(id); } catch (e) { logger.error("charge", id, e); await ev.data.after.ref.update({ payStatus: "failed", payError: String(e.message || e) }); } }
  }
  // sürücü statistikası
  if (b.driverId) await db.doc("taxiDriverProfiles/" + b.driverId).set({ trips: admin.firestore.FieldValue.increment(1) }, { merge: true }).catch(() => {});
});

exports.taxiChargeRide = onCall({ secrets: SECRETS }, async (req) => {
  await needAdmin(req); const r = await chargeRide(String(req.data && req.data.rideId || ""));
  if (!r.ok && !r.skip) throw new HttpsError("aborted", r.message || "Ödəniş alınmadı"); return r;
});

/* =============================================================================
   6) Admin: pul çıxarmanı kartla köçür (Epoint payout — refund-request)
   ============================================================================= */
exports.taxiPayout = onCall({ secrets: SECRETS }, async (req) => {
  const sPay = await settings(), by = await needAdmin(req), id = String(req.data && req.data.withdrawalId || "");
  const ref = db.doc("taxiWithdrawals/" + id);
  // 1) balansdan çıx və "processing" et (ikiqat ödənişin qarşısını alır)
  const w = await db.runTransaction(async (tx) => {
    const s = await tx.get(ref); if (!s.exists) throw new HttpsError("not-found", "Sorğu tapılmadı"); const v = s.data();
    if (v.status !== "pending") throw new HttpsError("failed-precondition", "Sorğu artıq işlənib");
    if (!v.cardId) throw new HttpsError("failed-precondition", "Saxlanmış kart yoxdur — əl ilə köçürün");
    const wal = await tx.get(db.doc("taxiWallets/" + v.uid));
    if ((wal.exists ? +wal.data().balance || 0 : 0) < +v.amount) throw new HttpsError("failed-precondition", "Balans kifayət etmir");
    walletTx(tx, wal, v.uid, -(+v.amount), "withdraw", "Pul çıxarma · " + (v.cardMask || ""), { withdrawalId: id });
    tx.update(ref, { status: "processing", by, processingAtMs: Date.now(), fee: wdFee(sPay, v.amount), net: r2(v.amount - wdFee(sPay, v.amount)) });
    return v;
  });
  const j = await epoint("refund-request", { card_id: w.cardId, order_id: "wd_" + id, amount: r2(w.amount - wdFee(sPay, w.amount)), currency: "AZN", description: "YouTaxi sürücü ödənişi" });
  if (j.status === "success") { await ref.update({ status: "paid", paidAtMs: Date.now(), transaction: j.transaction || "" }); return { ok: true }; }
  // alınmadı — pulu balansa qaytar
  await db.runTransaction(async (tx) => { const wal = await tx.get(db.doc("taxiWallets/" + w.uid)); walletTx(tx, wal, w.uid, +w.amount, "adjust", "Pul çıxarma alınmadı — geri qaytarıldı", { withdrawalId: id }); tx.update(ref, { status: "pending", payoutError: j.message || "" }); });
  throw new HttpsError("aborted", j.message || "Köçürmə alınmadı");
});

/* =============================================================================
   7) Gündəlik: paket avtomatik yenilənməsi + paketi bitənləri xəttdən çıxar
   ============================================================================= */
exports.taxiDaily = onSchedule({ schedule: "every 6 hours", timeZone: "Asia/Baku" }, async () => {
  const s = await settings(), fee = r2(s.pkgFee || 42), now = Date.now();
  const snap = await db.collection("taxiDriverProfiles").where("approved", "==", true).get();
  let renewed = 0, off = 0;
  for (const d of snap.docs) {
    const p = d.data(); if ((+p.paidUntilMs || 0) > now + 6 * 3600000 || p.autoRenew === false) continue;
    try {
      const ok = await db.runTransaction(async (tx) => {
        const w = await tx.get(db.doc("taxiWallets/" + d.id)), pr = await tx.get(d.ref);
        if ((+pr.data().paidUntilMs || 0) > now + 6 * 3600000) return true;
        if ((w.exists ? +w.data().balance || 0 : 0) < fee) return false;
        walletTx(tx, w, d.id, -fee, "weekly_fee", "Aylıq paket · avtomatik (balansdan)", { method: "wallet", weeks: 1, auto: true });
        extendPkg(tx, pr, d.id, 1); return true;
      });
      if (ok) renewed++;
      else if ((+p.paidUntilMs || 0) <= now) { await db.doc("taxiDrivers/" + d.id).set({ online: false, updatedAtMs: now }, { merge: true }); off++; }
    } catch (e) { logger.error("daily", d.id, e); }
  }
  logger.info("taxiDaily", { renewed, off });
});
