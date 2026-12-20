# YouTaxi — müştəri tətbiqi, admin paneli, Total Admin və ödəniş serveri

| Qovluq / fayl | Nədir | Ünvan (GitHub Pages) |
|---|---|---|
| `index.html` | **YouTaxi** müştəri tətbiqi | `https://seymur048ibrahimov-wq.github.io/youtaxi/` |
| `admin/` | **YouTaxi Admin** — sürücülər, sənədlər, sifarişlər, paketlər, pul çıxarma, promo, tariflər, AYNA hesabatı | `…/youtaxi/admin/` |
| `total-admin/` | **Total Admin** — GlobalAz, GO ROUTE və YouTaxi bir yerdə + kampaniyalar | `…/youtaxi/total-admin/` |
| `functions-taxi/` | Cloud Functions: Epoint ödənişləri, paket, balans, pul çıxarma, promo kompensasiyası | `europe-west1` |
| Sürücü tətbiqi | ayrıca repo **yousurucu** | `…/yousurucu/` |

> Total Admin üçün ayrıca repo açsanız, `total-admin/index.html` faylını oraya köçürmək kifayətdir. Fayldakı `LINKS` dəyişənində YouTaxi admin ünvanını yeniləyin.

## Biznes modeli
- Müştərinin ödədiyi pulun **hamısı sürücüyə** gedir: nağd sürücünün əlinə, onlayn kartla isə sürücünün balansına. Komissiya **0%**-dir.
- Şirkətin gəliri: **hər sürücüdən həftəlik 10 ₼ paket haqqı**. Paket bitəndə sürücü xəttə çıxa bilmir. Yeni sürücüyə **7 gün pulsuz** verilir.
- Pulsuz gediş kampaniyalarında sürücü yenə **tam qiyməti** alır: müştərinin ödəmədiyi hissəni şirkət sürücünün balansına yazır.

---

## SƏHƏR ETMƏLİ OLDUQLARINIZ (ardıcıllıqla)

### 1) Firestore qaydaları — 5 dəqiqə
`yousurucu/firestore.taxi.rules` faylını açın. **BAŞLA** ilə **BİTİR** arasındakı hissəni Firebase Console → Firestore → Rules bölməsində mövcud `match /databases/{database}/documents { … }` blokunun içinə yapışdırın və **Publish** basın.
Köhnə taksi qaydaları (`taxiDriverProfiles`, `taxiDrivers`, `taxiRides`) varsa, əvvəlcə onları silin.

### 2) Admin hesabı
Firestore → `admins` kolleksiyası → sənəd ID = sizin UID (Authentication səhifəsində görünür), sahə `active: true`. GO ROUTE admininə daxil olursunuzsa, bu sənəd artıq var.
Sonra `…/youtaxi/admin/` ünvanına daxil olun → **Tariflər və parametrlər** → **Yadda saxla**. Bununla `settings/taxi` sənədi yaranır.

### 3) GlobalAz serveri
GlobalAz reposuna yenilik göndərilib: CORS və kampaniya API-si. Render avtomatik yenidən yığacaq.
Total Admin → **GlobalAz-a qoşul** → GlobalAz admin parolunu yazın.

### 4) Kampaniya ("pizza al → taksi pulsuz")
Total Admin → **Kampaniyalar** bölməsində:
1. Başlıq, açar sözlər (`pizza`), endirim (100%), maksimum məbləğ (məs. 10 ₼) və kod sayını yazın.
2. **Yarat** basın.

Kodlar YouTaxi-də yaranır və GlobalAz-a göndərilir. Pizza sifariş edən müştəri kodu "Sifarişlərim" bölməsində görür, YouTaxi-də **Promo kod** yerinə yazır və gedişi pulsuz olur.
Sürücünün kompensasiyası Functions qoşulubsa avtomatik yazılır. Qoşulmayıbsa: Admin → **Onlayn ödənişlər** → **Hamısını balansa yaz**.

### 5) Kartla ödəniş (Epoint) — Epoint müqaviləsindən sonra
1. Epoint kabinetindən **public key** və **private key** alın. Result URL kimi bunu yazın:
   `https://europe-west1-bkaugo.cloudfunctions.net/epointCallback`
2. Kompüterdə bu repo qovluğunda:
   ```
   npm i -g firebase-tools
   firebase login
   cd functions-taxi && npm install && cd ..
   firebase functions:secrets:set EPOINT_PUBLIC_KEY
   firebase functions:secrets:set EPOINT_PRIVATE_KEY
   firebase deploy --only functions:taxi
   ```
   `functions:taxi` ayrıca codebase-dir, GO ROUTE funksiyalarına **toxunmur**.
3. Admin → Parametrlər → **"Onlayn kart ödənişləri aktivdir"** seçin.

Bundan sonra:
- müştəri kart əlavə edib onlayn ödəyə bilir
- sürücü kart əlavə edir, paketi kartla ödəyir, balansı artırır və pul çıxarır
- admin pul çıxarmanı bir düymə ilə sürücünün kartına köçürür

**Epoint olmadan da işləyir:**
- paket ofisdə nağd ödənilir (Admin → sürücü → **Paket ödənişi qəbul et**)
- pul çıxarmanı bank tətbiqi ilə özünüz köçürüb **Ödənildi** basırsınız

### 6) Play Market / App Store
`yousurucu/PLAY_STORE.md` faylına baxın. Paket ID-ləri: müştəri `az.goroute.youtaxi`, sürücü `az.goroute.youtaxi.surucu`.
⚠️ `assetlinks.json` faylı **`seymur048ibrahimov-wq.github.io`** adlı ayrıca repo-da `.well-known/` qovluğunda olmalıdır. Repo alt qovluğunda Android onu görmür.

---

## ⚖️ Hüquqi tələblər (Azərbaycan)
- **Sürücü:** AYNA-nın taksi minik daşımaları icazəsi (7 il), sürücü hazırlığı sertifikatı, VÖEN, tibbi arayış, texniki xidmət müqaviləsi, icbari sığorta. Avtomobil 8 yaşdan köhnə olmamalıdır. Bunların hamısı qeydiyyatda tələb olunur.
- **Şirkət (GO ROUTE MMC) — taksi sifarişi operatoru kimi:** Nazirlər Kabinetinin qərarına görə hər sifarişin adsızlaşdırılmış məlumatlarını **AYNA informasiya sisteminə real vaxtda** ötürmək lazımdır.
  - Admin → **AYNA hesabatı** bölməsi lazımi sahələri CSV kimi verir.
  - Real vaxt API-si üçün AYNA ilə əlaqə saxlayıb inteqrasiya sənədini alın. Bu, Functions-a əlavə ediləcək.
- **Onlayn ödəniş:** kart məlumatları bizdə saxlanmır, yalnız maska və Epoint `card_id` saxlanır (PCI DSS tələbi).

## Kolleksiyalar
`settings/taxi`, `taxiRides`, `taxiDriverProfiles`, `taxiDriverDocs`, `taxiDrivers`, `taxiPromos`, `promoCampaigns`, `taxiWallets`, `taxiWalletTx`, `taxiCards`, `taxiWithdrawals`, `taxiRides/{id}/msgs` (çat), `taxiSos` (SOS), `taxiPayments` (yalnız Functions). Qaydalar: `yousurucu/firestore.taxi.rules`.
