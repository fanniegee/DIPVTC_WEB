(() => {
  const statusNode = document.getElementById("whatsappConnectionStatus");
  const button = document.getElementById("whatsappConnectButton");
  const messageNode = document.getElementById("whatsappConnectionMessage");
  if (!statusNode || !button || !messageNode) return;

  let settings = null;
  let sdkPromise = null;
  let session = null;
  const statusMessage = (text, error = false) => {
    messageNode.textContent = text || "";
    messageNode.style.color = error ? "#9b2c2c" : "#167444";
  };
  async function api(path, options = {}) {
    const response = await fetch(path, {
      credentials: "same-origin",
      cache: "no-store",
      ...options,
      headers: { ...(options.body ? { "Content-Type": "application/json" } : {}), ...(options.headers || {}) }
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "The server could not complete this request.");
    return data;
  }
  function showStatus(data) {
    settings = data;
    if (data.configured && data.account) {
      const name = data.account.verifiedName ? " · " + data.account.verifiedName : "";
      statusNode.textContent = "Connected: " + (data.account.phoneNumber || "school WhatsApp number") + name + ". The Owner Portal stores the API authorization encrypted.";
      statusNode.style.background = "#f0fdf4";
      button.textContent = "Reconnect school WhatsApp";
    } else if (data.available) {
      statusNode.textContent = "Ready to connect. Meta will confirm coexistence before the server saves the school number.";
      statusNode.style.background = "#eff6ff";
      button.textContent = "Connect school WhatsApp";
    } else {
      statusNode.textContent = "Meta Embedded Signup is not ready yet. The Owner must create a Facebook Login for Business Embedded Signup configuration, then add its configuration ID to Render as WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID. Token encryption, Meta app credentials, and webhook settings must also be ready.";
      statusNode.style.background = "#fff7ed";
      button.textContent = "Connect school WhatsApp";
    }
    button.disabled = !data.available;
  }
  async function load() {
    try { showStatus(await api("/api/owner/whatsapp-assistant/connection")); }
    catch (error) { statusNode.textContent = error.message; statusNode.style.background = "#fff7ed"; button.disabled = true; }
  }
  function loadMetaSdk() {
    if (sdkPromise) return sdkPromise;
    sdkPromise = new Promise((resolve, reject) => {
      if (window.FB) return resolve(window.FB);
      window.fbAsyncInit = () => {
        try {
          window.FB.init({
            appId: settings.appId,
            autoLogAppEvents: true,
            xfbml: false,
            version: settings.graphVersion || "v27.0"
          });
          resolve(window.FB);
        } catch (error) { reject(error); }
      };
      const existing = document.querySelector('script[data-dipvtc-meta-sdk="true"]');
      if (existing) { existing.addEventListener("error", () => reject(new Error("Meta sign-in could not load.")), { once: true }); return; }
      const script = document.createElement("script");
      script.async = true;
      script.defer = true;
      script.crossOrigin = "anonymous";
      script.dataset.dipvtcMetaSdk = "true";
      script.src = "https://connect.facebook.net/en_US/sdk.js";
      script.onerror = () => reject(new Error("Meta sign-in could not load. Check the browser connection and try again."));
      document.head.append(script);
      setTimeout(() => { if (!window.FB) reject(new Error("Meta sign-in did not finish loading. Please try again.")); }, 12000);
    });
    return sdkPromise;
  }
  async function completeIfReady() {
    if (!session || !session.code || !session.payload || session.sending) return;
    const payload = session.payload;
    const code = session.code;
    if (payload.event !== "FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING") {
      session = null;
      statusMessage("Meta did not complete the WhatsApp Business app coexistence flow. The school number was not saved.", true);
      button.disabled = false;
      return;
    }
    const data = payload.data || {};
    if (!data.waba_id || !data.phone_number_id) {
      session = null;
      statusMessage("Meta did not return the school WhatsApp account IDs. Please restart the connection.", true);
      button.disabled = false;
      return;
    }
    session.sending = true;
    button.disabled = true;
    button.textContent = "Securely connecting…";
    statusMessage("Meta confirmed coexistence. The server is verifying the school number and saving its authorization.");
    try {
      await api("/api/owner/whatsapp-assistant/connect", {
        method: "POST",
        body: JSON.stringify({ code, wabaId: data.waba_id, phoneNumberId: data.phone_number_id, flowEvent: payload.event })
      });
      session = null;
      statusMessage("School WhatsApp connected. The existing WhatsApp Business app remains available alongside Cloud API.");
      await load();
    } catch (error) {
      session = null;
      statusMessage(error.message, true);
      button.disabled = false;
    }
  }
  function onMetaMessage(event) {
    const origin = String(event.origin || "");
    let host = "";
    try { host = new URL(origin).hostname.toLowerCase(); } catch { return; }
    if (!(host === "facebook.com" || host.endsWith(".facebook.com"))) return;
    let message;
    try { message = typeof event.data === "string" ? JSON.parse(event.data) : event.data; } catch { return; }
    if (!message || message.type !== "WA_EMBEDDED_SIGNUP" || !session) return;
    session.payload = message;
    if (message.event === "CANCEL") {
      session = null;
      statusMessage("You cancelled Meta signup. No WhatsApp settings were changed.", true);
      button.disabled = false;
      return;
    }
    if (message.event === "ERROR") {
      session = null;
      statusMessage("Meta reported an onboarding error. No WhatsApp settings were changed.", true);
      button.disabled = false;
      return;
    }
    completeIfReady();
  }
  window.addEventListener("message", onMetaMessage);
  button.addEventListener("click", async () => {
    if (!settings || !settings.available) return;
    button.disabled = true;
    statusMessage("Opening Meta sign-in. Continue with the school business portfolio.");
    try {
      const FB = await loadMetaSdk();
      session = { code: "", payload: null, sending: false };
      FB.login(response => {
        if (!session) return;
        const code = String(response?.authResponse?.code || "");
        if (!code) {
          session = null;
          statusMessage("Meta sign-in did not return an authorization code. No WhatsApp settings were changed.", true);
          button.disabled = false;
          return;
        }
        session.code = code;
        completeIfReady();
      }, {
        config_id: settings.configId,
        response_type: "code",
        override_default_response_type: true,
        extras: { setup: {}, featureType: "whatsapp_business_app_onboarding", sessionInfoVersion: "3" }
      });
      setTimeout(() => {
        if (session && !session.sending && (!session.code || !session.payload)) {
          session = null;
          statusMessage("Meta signup was not completed. You can safely try again; the school number has not been changed.", true);
          button.disabled = false;
        }
      }, 600000);
    } catch (error) {
      session = null;
      statusMessage(error.message || "Could not open Meta sign-in.", true);
      button.disabled = false;
    }
  });
  api("/api/owner/whatsapp-assistant/connection").then(data => {
    showStatus(data);
    settings.appId = data.appId;
    settings.configId = data.configId;
    settings.graphVersion = data.graphVersion;
  }).catch(error => {
    statusNode.textContent = error.message;
    statusNode.style.background = "#fff7ed";
    button.disabled = true;
  });
})();