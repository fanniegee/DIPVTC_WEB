const crypto = require("node:crypto");

const clean = (value, max = 500) => String(value ?? "").trim().slice(0, max);
const digits = value => String(value || "").replace(/\D/g, "");
const graphVersion = () => String(process.env.WHATSAPP_GRAPH_API_VERSION || "v27.0").trim();

function encryptionKey() {
  const value = String(process.env.SOCIAL_TOKEN_ENCRYPTION_KEY || "").trim();
  if (!/^[a-f0-9]{64}$/i.test(value)) throw Object.assign(new Error("WhatsApp token encryption is not configured. Set SOCIAL_TOKEN_ENCRYPTION_KEY in Render."), { status: 503 });
  return Buffer.from(value, "hex");
}
function encrypt(value) {
  const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const body = Buffer.concat([cipher.update(String(value), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
}
function decrypt(value) {
  const [version, iv, tag, body] = String(value || "").split(".");
  if (version !== "v1" || !iv || !tag || !body) throw new Error("Saved WhatsApp authorization is invalid.");
  const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
}
async function graphJson(url, token, method = "GET") {
  const response = await fetch(url, {
    method,
    headers: { Authorization: "Bearer " + token, ...(method === "POST" ? { "Content-Type": "application/json" } : {}) },
    ...(method === "POST" ? { body: "{}" } : {}),
    signal: AbortSignal.timeout(15000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) throw Object.assign(new Error("Meta could not complete WhatsApp onboarding. Check the app review status, permissions, and business account eligibility."), { status: 502 });
  return data;
}
function metaSettingsReady() {
  return /^\d{6,30}$/.test(String(process.env.SOCIAL_META_CLIENT_ID || "")) &&
    !!String(process.env.SOCIAL_META_CLIENT_SECRET || "").trim() &&
    /^\d{6,30}$/.test(String(process.env.WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID || "")) &&
    /^[a-f0-9]{64}$/i.test(String(process.env.SOCIAL_TOKEN_ENCRYPTION_KEY || "")) &&
    !!String(process.env.WHATSAPP_APP_SECRET || "").trim();
}
async function ensureWhatsAppConnectionTable(pool) {
  await pool.query("CREATE TABLE IF NOT EXISTS whatsapp_assistant_connection (" +
    "id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1)," +
    "waba_id VARCHAR(30) NOT NULL," +
    "phone_number_id VARCHAR(30) NOT NULL," +
    "display_phone_number VARCHAR(40) NOT NULL DEFAULT ''," +
    "verified_name VARCHAR(180) NOT NULL DEFAULT ''," +
    "token_ciphertext TEXT NOT NULL," +
    "connected_by UUID REFERENCES app_users(id) ON DELETE SET NULL," +
    "connected_at TIMESTAMPTZ NOT NULL DEFAULT NOW()," +
    "updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
}
async function getWhatsAppRuntimeConfig(pool) {
  const result = await pool.query("SELECT phone_number_id, token_ciphertext FROM whatsapp_assistant_connection WHERE id=1");
  if (!result.rowCount) return null;
  let auth;
  try { auth = JSON.parse(decrypt(result.rows[0].token_ciphertext)); }
  catch { throw new Error("Saved WhatsApp authorization could not be decrypted. Reconnect it from Owner → School Account Connections."); }
  return { phoneNumberId: String(result.rows[0].phone_number_id), accessToken: String(auth.accessToken || "") };
}
function installWhatsAppConnectionRoutes(app, { pool, requireRole }) {
  const owner = requireRole("owner");
  app.get("/api/owner/whatsapp-assistant/connection", owner, async (_req, res, next) => {
    try {
      const result = await pool.query("SELECT waba_id,phone_number_id,display_phone_number,verified_name,connected_at FROM whatsapp_assistant_connection WHERE id=1");
      const row = result.rows[0];
      res.setHeader("Cache-Control", "no-store");
      return res.json({
        available: metaSettingsReady(),
        appId: String(process.env.SOCIAL_META_CLIENT_ID || "").trim(),
        configId: String(process.env.WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID || "").trim(),
        graphVersion: graphVersion(),
        configured: !!row,
        account: row ? { wabaId: row.waba_id, phoneNumberId: row.phone_number_id, phoneNumber: row.display_phone_number, verifiedName: row.verified_name, connectedAt: row.connected_at } : null
      });
    } catch (error) { next(error); }
  });
  app.post("/api/owner/whatsapp-assistant/connect", owner, async (req, res, next) => {
    try {
      if (!metaSettingsReady()) return res.status(503).json({ error: "Meta Embedded Signup is not ready. Set the Login for Business configuration ID and token encryption key in Render." });
      const code = clean(req.body?.code, 4096);
      const wabaId = clean(req.body?.wabaId, 30);
      const phoneNumberId = clean(req.body?.phoneNumberId, 30);
      const flowEvent = clean(req.body?.flowEvent, 80);
      if (!code || !/^\d{5,30}$/.test(wabaId) || !/^\d{5,30}$/.test(phoneNumberId)) return res.status(400).json({ error: "Meta did not return a complete WhatsApp account connection." });
      if (flowEvent !== "FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING") return res.status(409).json({ error: "Meta did not confirm the WhatsApp Business app coexistence flow. The school number was not connected or changed." });
      const version = graphVersion();
      if (!/^v\d+\.0$/.test(version)) return res.status(503).json({ error: "WhatsApp Graph API version is not configured correctly." });
      const tokenUrl = new URL("https://graph.facebook.com/" + version + "/oauth/access_token");
      tokenUrl.search = new URLSearchParams({ client_id: process.env.SOCIAL_META_CLIENT_ID, client_secret: process.env.SOCIAL_META_CLIENT_SECRET, code }).toString();
      const tokenResponse = await fetch(tokenUrl, { signal: AbortSignal.timeout(15000) });
      const tokenData = await tokenResponse.json().catch(() => ({}));
      const accessToken = String(tokenData.access_token || "");
      if (!tokenResponse.ok || tokenData.error || !accessToken) return res.status(502).json({ error: "Meta did not return a WhatsApp business token. Check the app's Tech Provider status and App Review permissions." });
      const phoneUrl = new URL("https://graph.facebook.com/" + version + "/" + phoneNumberId);
      phoneUrl.searchParams.set("fields", "id,display_phone_number,verified_name,is_on_biz_app,platform_type");
      const phone = await graphJson(phoneUrl, accessToken);
      if (String(phone.id || "") !== phoneNumberId || phone.is_on_biz_app !== true || String(phone.platform_type || "").toUpperCase() !== "CLOUD_API") {
        return res.status(409).json({ error: "Meta has not confirmed that this number is active in both WhatsApp Business and Cloud API. Nothing was saved; the existing WhatsApp app remains untouched." });
      }
      const wabaPhoneUrl = new URL("https://graph.facebook.com/" + version + "/" + wabaId + "/phone_numbers");
      wabaPhoneUrl.searchParams.set("fields", "id,display_phone_number");
      const wabaPhones = await graphJson(wabaPhoneUrl, accessToken);
      if (!(Array.isArray(wabaPhones.data) && wabaPhones.data.some(item => String(item.id || "") === phoneNumberId))) return res.status(409).json({ error: "Meta returned a phone number that does not belong to the selected WhatsApp account. Nothing was saved." });
      const expectedPhone = String(process.env.WHATSAPP_EXPECTED_PHONE_NUMBER || "").trim();
      if (expectedPhone && digits(phone.display_phone_number) !== digits(expectedPhone)) return res.status(409).json({ error: "The connected number does not match the school number configured for this service. Nothing was saved." });
      await graphJson("https://graph.facebook.com/" + version + "/" + wabaId + "/subscribed_apps", accessToken, "POST");
      const cipher = encrypt(JSON.stringify({ accessToken }));
      const saved = await pool.query("INSERT INTO whatsapp_assistant_connection(id,waba_id,phone_number_id,display_phone_number,verified_name,token_ciphertext,connected_by,connected_at,updated_at) " +
        "VALUES(1,$1,$2,$3,$4,$5,$6,NOW(),NOW()) " +
        "ON CONFLICT(id) DO UPDATE SET waba_id=EXCLUDED.waba_id,phone_number_id=EXCLUDED.phone_number_id,display_phone_number=EXCLUDED.display_phone_number,verified_name=EXCLUDED.verified_name,token_ciphertext=EXCLUDED.token_ciphertext,connected_by=EXCLUDED.connected_by,connected_at=NOW(),updated_at=NOW() " +
        "RETURNING waba_id,phone_number_id,display_phone_number,verified_name,connected_at",
        [wabaId, phoneNumberId, clean(phone.display_phone_number, 40), clean(phone.verified_name, 180), cipher, req.user.id]);
      await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'whatsapp-assistant-connected',$2)", [req.user.id, (saved.rows[0].display_phone_number + " · coexistence").slice(0, 180)]);
      res.setHeader("Cache-Control", "no-store");
      return res.json({ ok: true, account: { phoneNumber: saved.rows[0].display_phone_number, verifiedName: saved.rows[0].verified_name, connectedAt: saved.rows[0].connected_at } });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  });
}
module.exports = { ensureWhatsAppConnectionTable, getWhatsAppRuntimeConfig, installWhatsAppConnectionRoutes };