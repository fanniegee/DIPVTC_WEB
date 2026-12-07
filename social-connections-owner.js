(() => {
  const labels = {meta:"Facebook + Instagram",tiktok:"TikTok",youtube:"YouTube",linkedin:"LinkedIn"};
  const escText = (node,text) => { node.textContent = text || ""; return node; };
  const el = (tag,cls,text) => { const node=document.createElement(tag); if(cls)node.className=cls; if(text!==undefined)node.textContent=text; return node; };
  async function api(path,options={}) {
    const response=await fetch(path,{credentials:"same-origin",cache:"no-store",...options,headers:{...(options.body?{"Content-Type":"application/json"}:{}),...(options.headers||{})}});
    const data=await response.json().catch(()=>({}));
    if(!response.ok)throw Error(data.error||`Request failed (${response.status}).`);
    return data;
  }
  function message(text,good=false) {
    const node=document.getElementById("socialConnectionMessage");
    if(node){node.textContent=text;node.style.color=good?"#167444":"#9b2c2c";}
  }
  function detailText(provider,info={}) {
    if(provider==="meta") {
      const pages=(info.facebookPages||[]).map(x=>x.name).filter(Boolean);
      const instagram=(info.instagramAccounts||[]).map(x=>x.username?`@${x.username}`:x.pageName).filter(Boolean);
      return [pages.length?`Facebook Pages: ${pages.join(", ")}`:"No accessible Facebook Page found.",instagram.length?`Instagram: ${instagram.join(", ")}`:"No linked Instagram business account found."].join(" · ");
    }
    if(provider==="youtube")return `Channel: ${info.channelTitle||"YouTube channel"}`;
    if(provider==="linkedin")return `Authorized by: ${info.memberName||"LinkedIn member"}. Organization posting also requires the member to have page-admin rights and the app to be approved.`;
    if(provider==="tiktok")return info.username?`Account: @${info.username}`:"TikTok account authorized.";
    return "";
  }
  function renderProvider(item) {
    const card=el("article","box"),head=el("div");head.style.cssText="display:flex;justify-content:space-between;gap:10px;align-items:start";
    const title=el("h4","",item.label),status=el("span","",item.connected?"Connected":"Not connected");
    status.style.cssText=`font-size:11px;font-weight:800;padding:5px 8px;border-radius:20px;background:${item.connected?"#dcfce7":"#f1f5f9"};color:${item.connected?"#166534":"#475569"}`;
    head.append(title,status);card.append(head);
    card.append(el("p","",item.connected?item.accountName:"Connect the official school account using its platform sign-in."));
    if(item.connected&&item.accountInfo)card.append(el("p","",detailText(item.provider,item.accountInfo)));
    card.append(el("p","",item.configured?"Developer app credentials are configured.":`Waiting for server settings: ${item.provider==="meta"?"SOCIAL_META_CLIENT_ID and SOCIAL_META_CLIENT_SECRET":item.provider==="tiktok"?"SOCIAL_TIKTOK_CLIENT_KEY and SOCIAL_TIKTOK_CLIENT_SECRET":item.provider==="youtube"?"SOCIAL_GOOGLE_CLIENT_ID and SOCIAL_GOOGLE_CLIENT_SECRET":"SOCIAL_LINKEDIN_CLIENT_ID and SOCIAL_LINKEDIN_CLIENT_SECRET"}.`));
    const callback=el("code","",item.callbackUrl);callback.style.cssText="display:block;word-break:break-all;padding:8px;background:#f8fafc;border-radius:6px;font-size:11px;margin:8px 0";
    const copy=el("button","btn btn-light","Copy callback URL");copy.type="button";copy.addEventListener("click",async()=>{try{await navigator.clipboard.writeText(item.callbackUrl);message(`${item.label} callback URL copied.`,true);}catch{message(`Copy unavailable. Callback URL: ${item.callbackUrl}`);}});
    const controls=el("div");controls.style.cssText="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px";
    const connect=el("button","btn btn-dark",item.connected?"Reconnect account":"Connect account");connect.type="button";connect.disabled=!item.configured||!item.encryptionConfigured;connect.addEventListener("click",async()=>{connect.disabled=true;connect.textContent="Opening platform…";try{const result=await api(`/api/owner/social-connections/${encodeURIComponent(item.provider)}/connect`,{method:"POST",body:"{}"});window.location.assign(result.authorizeUrl);}catch(error){message(error.message);connect.disabled=!item.configured||!item.encryptionConfigured;connect.textContent=item.connected?"Reconnect account":"Connect account";}});
    controls.append(connect,copy);
    if(item.connected){const disconnect=el("button","btn btn-light","Disconnect saved account");disconnect.type="button";disconnect.addEventListener("click",async()=>{if(!window.confirm(`Remove the saved ${item.label} connection from this portal? You may also need to revoke it in that platform’s security settings.`))return;disconnect.disabled=true;try{await api(`/api/owner/social-connections/${encodeURIComponent(item.provider)}`,{method:"DELETE"});message(`${item.label} connection removed.`,true);load();}catch(error){message(error.message);disconnect.disabled=false;}});controls.append(disconnect);if(item.expiresAt)card.append(el("small","",`Authorization expires: ${new Date(item.expiresAt).toLocaleString()}`));}
    card.append(callback,controls);
    return card;
  }
  async function load(){
    const setup=document.getElementById("socialConnectionSetup"),root=document.getElementById("socialConnectionList");if(!root)return;
    root.replaceChildren();
    try{
      const data=await api("/api/owner/social-connections");
      escText(setup,`Token encryption ${data.encryptionConfigured?"is ready":"is not configured"}. Add the dedicated SOCIAL_TOKEN_ENCRYPTION_KEY in Render Environment before connecting accounts. Changing the encryption key later requires reconnecting saved accounts. Then add each platform’s developer credentials there; this page never displays or stores those secrets.`);
      if(setup)data.encryptionConfigured?setup.style.background="#f0fdf4":setup.style.background="#fff7ed";
      for(const item of data.providers||[]){item.encryptionConfigured=data.encryptionConfigured;root.append(renderProvider(item));}
    }catch(error){if(setup)escText(setup,error.message);message(error.message);}
  }
  function init(){
    if(!document.getElementById("socialConnectionList"))return;
    const params=new URLSearchParams(location.search),result=params.get("social_connection"),provider=params.get("provider");
    if(result)message(result==="connected"?`${labels[provider]||"Social account"} connected successfully. Check the page and channel names below.`:`${labels[provider]||"Social account"} could not be connected. Confirm the developer app callback URL, required permissions and account eligibility.`,result==="connected");
    const nav=document.querySelector('.menu-item[onclick*="socialConnections"]');if(location.hash==="#socialConnections"&&nav&&typeof window.setActive==="function")window.setActive(nav,"socialConnections");
    if(result)history.replaceState({},"",location.pathname+location.hash);
    load();
  }
  if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",init,{once:true});else init();
})();
