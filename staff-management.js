(() => {
  const $ = (id) => document.getElementById(id);
  const roles = [
    ["principal", "Principal"], ["teacher", "Teacher"],
    ["admissions", "Admissions"], ["finance", "Finance"],
    ["content", "Content Manager"], ["front_desk", "Front Desk"],
    ["driver", "Driver"], ["staff", "Staff"]
  ];
  const node = (tag, text = "") => {
    const element = document.createElement(tag);
    element.textContent = text;
    return element;
  };
  async function request(url, options) {
    const response = await fetch(url, { credentials: "same-origin", cache: "no-store", ...options });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Staff information could not be loaded.");
    return data;
  }
  function showModal(titleText, content) {
    const overlay = node("div");
    overlay.style.cssText = "position:fixed;inset:0;z-index:10000;background:#081a33a8;display:grid;place-items:center;padding:16px;overflow:auto";
    const panel = node("section");
    panel.style.cssText = "width:min(760px,100%);max-height:92vh;overflow:auto;background:#fff;border-radius:14px;padding:22px;box-shadow:0 18px 60px #07152e55";
    const heading = node("h2", titleText);
    heading.style.marginTop = "0";
    panel.append(heading, content);
    overlay.append(panel);
    overlay.addEventListener("click", (event) => { if (event.target === overlay) overlay.remove(); });
    document.body.append(overlay);
    return overlay;
  }
  async function editStaff(member, status = member.staff_status || (member.active ? "active" : "disabled")) {
    const form = node("form");
    form.style.cssText = "display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px";
    const fields = {};
    const addInput = (key, label, value, type = "text") => {
      const wrap = node("label", label);
      wrap.style.cssText = "display:grid;gap:5px;font-size:13px;font-weight:600;color:#24364b";
      const input = document.createElement("input");
      input.type = type;
      input.value = value || "";
      input.required = true;
      input.maxLength = key === "email" ? 254 : 180;
      input.style.cssText = "padding:10px;border:1px solid #cad5e3;border-radius:8px;font:inherit;font-weight:400";
      fields[key] = input;
      wrap.append(input);
      form.append(wrap);
    };
    const addSelect = (key, label, options, selected) => {
      const wrap = node("label", label);
      wrap.style.cssText = "display:grid;gap:5px;font-size:13px;font-weight:600;color:#24364b";
      const select = document.createElement("select");
      select.style.cssText = "padding:10px;border:1px solid #cad5e3;border-radius:8px;background:white;font:inherit;font-weight:400";
      for (const [value, text] of options) {
        const option = node("option", text);
        option.value = value;
        option.selected = value === selected;
        select.append(option);
      }
      fields[key] = select;
      wrap.append(select);
      form.append(wrap);
    };
    addInput("displayName", "Staff name", member.display_name);
    addInput("email", "Email / sign-in address", member.email, "email");
    addSelect("role", "Role", roles, member.role || "staff");
    addInput("roleTitle", "Position title", member.role_title || member.role);
    addInput("section", "School section / assigned scope", member.section || "All Sections");
    addSelect("staffStatus", "Account access", [["active", "Active"], ["suspended", "Suspended"], ["disabled", "Disabled"]], status);
    const note = node("p", "Suspended or disabled accounts cannot sign in. Their account and records remain in the system.");
    note.style.cssText = "grid-column:1/-1;color:#64748b;font-size:12px;margin:0";
    form.append(note);
    const actions = node("div");
    actions.style.cssText = "grid-column:1/-1;display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap";
    const cancel = node("button", "Cancel");
    cancel.type = "button";
    cancel.className = "btn light";
    const save = node("button", "Save staff changes");
    save.type = "submit";
    save.className = "btn peach";
    actions.append(cancel, save);
    form.append(actions);
    const modal = showModal("Edit staff account", form);
    cancel.onclick = () => modal.remove();
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      save.disabled = true;
      try {
        await request(`/api/admin/staff/${encodeURIComponent(member.id)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(Object.fromEntries(Object.entries(fields).map(([key, input]) => [key, input.value.trim()])))
        });
        modal.remove();
        await render();
      } catch (error) {
        alert(error.message);
      } finally { save.disabled = false; }
    });
  }
  async function viewPrivateProfile(member) {
    const data = await request(`/api/admin/staff/${encodeURIComponent(member.id)}/private-profile`);
    const profile = data.profile || {};
    const content = node("div");
    content.style.cssText = "display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px";
    for (const [label, value] of [
      ["Health information", profile.healthInformation], ["Qualifications", profile.qualifications],
      ["Current address", profile.currentAddress], ["Bank", profile.bankName],
      ["Account name", profile.bankAccountName], ["Account number", profile.bankAccountNumber],
      ["Branch", profile.bankBranch]
    ]) {
      const item = node("div");
      item.style.cssText = "padding:11px;border:1px solid #e2e8f0;border-radius:9px;white-space:pre-wrap;overflow-wrap:anywhere";
      const strong = node("strong", label);
      strong.style.display = "block";
      item.append(strong, node("span", value || "Not provided"));
      content.append(item);
    }
    for (const documentInfo of data.documents || []) {
      const link = node("a", `Open ${documentInfo.original_name}`);
      link.href = `/api/admin/staff/${encodeURIComponent(member.id)}/private-profile/documents/${encodeURIComponent(documentInfo.id)}`;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.style.gridColumn = "1/-1";
      content.append(link);
    }
    const close = node("button", "Close");
    close.type = "button";
    close.className = "btn light";
    close.style.cssText = "grid-column:1/-1;justify-self:end";
    content.append(close);
    const modal = showModal(`Private staff profile · ${member.display_name || member.email}`, content);
    close.onclick = () => modal.remove();
  }
  async function render() {
    const root = $("usersFullList");
    if (!root) return;
    try {
      const data = await request("/api/admin/staff-role-assignments");
      const members = data.staff || [];
      root.replaceChildren();
      if (!members.length) { root.append(node("p", "No staff accounts are recorded yet.")); return; }
      for (const member of members) {
        const card = node("article");
        card.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:13px;border:1px solid #e2e8f0;border-radius:10px;margin:8px 0;background:#fff";
        const info = node("div");
        const title = node("strong", member.display_name || "Staff member");
        const details = node("div", `${member.email} · ${member.role_title || member.role} · ${member.section || "All Sections"}`);
        details.style.cssText = "font-size:12px;color:#64748b;margin-top:4px";
        const state = node("span", member.staff_status || (member.active ? "Active" : "Disabled"));
        state.style.cssText = `display:inline-block;margin-top:6px;padding:3px 8px;border-radius:20px;font-size:11px;font-weight:700;background:${member.active ? "#e8f6ee" : "#fff1e6"};color:${member.active ? "#17643b" : "#8b4b00"}`;
        info.append(title, details, state);
        const actions = node("div");
        actions.style.cssText = "display:flex;gap:6px;flex-wrap:wrap";
        const button = (text, handler) => {
          const item = node("button", text);
          item.type = "button";
          item.className = "btn light";
          item.onclick = () => handler().catch(error => alert(error.message));
          actions.append(item);
        };
        button("Edit details", () => editStaff(member));
        button("Manage access", () => editStaff(member));
        button("Private profile", () => viewPrivateProfile(member));
        card.append(info, actions);
        root.append(card);
      }
    } catch (error) {
      root.replaceChildren(node("p", `Staff directory could not be loaded: ${error.message}`));
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", render, { once: true });
  else render();
})();
