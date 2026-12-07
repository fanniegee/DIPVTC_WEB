const crypto = require("node:crypto");

const PROVIDERS = {
  meta: {label:"Facebook + Instagram", clientId:"SOCIAL_META_CLIENT_ID", clientSecret:"SOCIAL_META_CLIENT_SECRET", authorize:"https://www.facebook.com/v27.0/dialog/oauth", scopes:["pages_show_list","pages_read_engagement","pages_manage_posts","instagram_basic","instagram_content_publish"]},
  tiktok: {label:"TikTok", clientId:"SOCIAL_TIKTOK_CLIENT_KEY", clientSecret:"SOCIAL_TIKTOK_CLIENT_SECRET", authorize:"https://www.tiktok.com/v2/auth/authorize/", scopes:["user.info.basic","video.publish","video.upload"]},
  youtube: {label:"YouTube", clientId:"SOCIAL_GOOGLE_CLIENT_ID", clientSecret:"SOCIAL_GOOGLE_CLIENT_SECRET", authorize:"https://accounts.google.com/o/oauth2/v2/auth", scopes:["openid","email","profile","https://www.googleapis.com/auth/youtube.readonly","https://www.googleapis.com/auth/youtube.upload"]},
  linkedin: {label:"LinkedIn", clientId:"SOCIAL_LINKEDIN_CLIENT_ID", clientSecret:"SOCIAL_LINKEDIN_CLIENT_SECRET", authorize:"https://www.linkedin.com/oauth/v2/authorization", scopes:["openid","profile","w_organization_social"]}
};

const clean = (value, max = 500) => String(value ?? "").trim().slice(0, max);
const safeProvider = value => Object.hasOwn(PROVIDERS, String(value || "").toLowerCase()) ? String(value).toLowerCase() : "";
const hash = value => crypto.createHash("sha256").update(String(value)).digest("hex");

function encryptionKey() {
  const value = String(process.env.SOCIAL_TOKEN_ENCRYPTION_KEY || "").trim();
  if (!/^[a-f0-9]{64}$/i.test(value)) throw Object.assign(new Error("Social account encryption is not configured. The Owner must add SOCIAL_TOKEN_ENCRYPTION_KEY to the server settings."), {status:503});
  return Buffer.from(value, "hex");
}

function encrypt(value) {
  const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv("aes-256-gcm",encryptionKey(),iv),body=Buffer.concat([cipher.update(String(value),"utf8"),cipher.final()]);
  return ["v1",iv.toString("base64url"),cipher.getAuthTag().toString("base64url"),body.toString("base64url")].join(".");
}

function decrypt(value) {
  const [version,iv,tag,body]=String(value||"").split(".");
  if(version!=="v1"||!iv||!tag||!body)throw new Error("Saved social authorization is invalid.");
  const decipher=crypto.createDecipheriv("aes-256-gcm",encryptionKey(),Buffer.from(iv,"base64url"));decipher.setAuthTag(Buffer.from(tag,"base64url"));
  return Buffer.concat([decipher.update(Buffer.from(body,"base64url")),decipher.final()]).toString("utf8");
}

function appBase(req) {
  const configured=String(process.env.PUBLIC_BASE_URL||"").trim();
  const base=(configured||`${req.protocol}://${req.get("host")}`).replace(/\/+$/g,"");
  const url=new URL(base);
  if(url.protocol!=="https:"&&process.env.NODE_ENV==="production")throw Object.assign(new Error("Set PUBLIC_BASE_URL to the school’s HTTPS site before connecting social accounts."),{status:503});
  return url.origin;
}

function callbackUrl(req, provider) { return `${appBase(req)}/api/social/oauth/${provider}/callback`; }
function configured(provider) { const p=PROVIDERS[provider];return !!(process.env[p.clientId]&&process.env[p.clientSecret]); }
function tokenPayload(provider,body) {
  if(provider==="meta"||provider==="google")return body;
  return body?.data||body;
}

async function postForm(url, fields) {
  const response=await fetch(url,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded","Cache-Control":"no-cache"},body:new URLSearchParams(Object.entries(fields).filter(([,v])=>v!==undefined&&v!==null&&v!==""))});
  const data=await response.json().catch(()=>({}));
  if(!response.ok||data.error||data.error_description)throw new Error("The platform could not complete authorization. Check its developer app, callback URL and approved permissions.");
  return data;
}

async function getJson(url, accessToken, headers={}) {
  const response=await fetch(url,{headers:{Authorization:`Bearer ${accessToken}`,...headers}}),data=await response.json().catch(()=>({}));
  const error=data.error,successfulTikTokEnvelope=error&&typeof error==="object"&&String(error.code||"").toLowerCase()==="ok";
  if(!response.ok||(error&&!successfulTikTokEnvelope)||data.error_description)throw new Error("The platform account authorized, but its account details could not be read. Check the approved account permissions.");
  return data;
}

async function identifyAccount(provider, accessToken) {
  if(provider==="meta") {
    const version=String(process.env.SOCIAL_META_GRAPH_VERSION||"v27.0").replace(/[^v0-9.]/g,"");
    const user=await getJson(`https://graph.facebook.com/${version}/me?fields=id,name`,accessToken);
    const pageData=await getJson(`https://graph.facebook.com/${version}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}`,accessToken);
    const pages=(Array.isArray(pageData.data)?pageData.data:[]).map(page=>({id:String(page.id||""),name:clean(page.name,180),accessToken:String(page.access_token||""),instagramId:String(page.instagram_business_account?.id||""),instagramUsername:clean(page.instagram_business_account?.username,100)}));
    return {name:pages.map(page=>page.name).filter(Boolean).join(", ")||clean(user.name,180)||"Meta account",id:user.id||"",detail:{facebookPages:pages.map(({id,name})=>({id,name})),instagramAccounts:pages.filter(page=>page.instagramId).map(page=>({id:page.instagramId,username:page.instagramUsername,pageName:page.name}))},secretDetail:{facebookPages:pages}};
  }
  if(provider==="tiktok") {
    const data=await getJson("https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name",accessToken);
    const user=data.data?.user||{};
    return {name:clean(user.display_name,180)||"TikTok account",id:String(user.open_id||""),detail:{},secretDetail:{}};
  }
  if(provider==="youtube") {
    const data=await getJson("https://www.googleapis.com/youtube/v3/channels?part=snippet,id&mine=true",accessToken);
    const channel=data.items?.[0];
    if(!channel)throw new Error("No YouTube channel was found for this Google account. Create the school channel, then connect again.");
    return {name:clean(channel.snippet?.title,180)||"YouTube channel",id:String(channel.id||""),detail:{channelId:String(channel.id||""),channelTitle:clean(channel.snippet?.title,180)},secretDetail:{}};
  }
  if(provider==="linkedin") {
    const data=await getJson("https://api.linkedin.com/v2/userinfo",accessToken);
    return {name:clean(data.name,180)||"LinkedIn member",id:String(data.sub||""),detail:{memberName:clean(data.name,180)},secretDetail:{}};
  }
  throw new Error("This social platform is not supported.");
}

async function ensureSocialConnectionTables(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS front_desk_social_connections (
      provider VARCHAR(24) PRIMARY KEY CHECK (provider IN ('meta','tiktok','youtube','linkedin')),
      account_id VARCHAR(220) NOT NULL DEFAULT '',
      account_name VARCHAR(180) NOT NULL DEFAULT '',
      account_info JSONB NOT NULL DEFAULT '{}'::jsonb,
      token_ciphertext TEXT NOT NULL,
      refresh_ciphertext TEXT,
      granted_scopes TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
      expires_at TIMESTAMPTZ,
      connected_by UUID REFERENCES app_users(id) ON DELETE SET NULL,
      connected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS front_desk_social_oauth_states (
      state_hash CHAR(64) PRIMARY KEY,
      provider VARCHAR(24) NOT NULL CHECK (provider IN ('meta','tiktok','youtube','linkedin')),
      initiated_by UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
      verifier_ciphertext TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      consumed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS front_desk_social_oauth_states_expiry_idx ON front_desk_social_oauth_states(expires_at);
  `);
}

function installSocialConnectionRoutes(app,{pool,requireRole,publicUrl}) {
  const owner=requireRole("owner");
  const frontDesk=requireRole("front_desk","owner","admin");

  app.get("/api/owner/social-connections",owner,async(req,res,next)=>{
    try {
      const rows=await pool.query("SELECT provider,account_id,account_name,account_info,granted_scopes,expires_at,connected_at FROM front_desk_social_connections ORDER BY provider");
      const saved=new Map(rows.rows.map(row=>[row.provider,row]));
      const providers=Object.entries(PROVIDERS).map(([key,value])=>{
        const row=saved.get(key);
        return {provider:key,label:value.label,configured:configured(key),callbackUrl:callbackUrl(req,key),connected:!!row,accountName:row?.account_name||"",accountId:row?.account_id||"",accountInfo:row?.account_info||{},grantedScopes:row?.granted_scopes||[],expiresAt:row?.expires_at||null,connectedAt:row?.connected_at||null};
      });
      res.setHeader("Cache-Control","no-store");res.json({encryptionConfigured:/^[a-f0-9]{64}$/i.test(String(process.env.SOCIAL_TOKEN_ENCRYPTION_KEY||"")),providers});
    } catch(error){next(error);}
  });

  app.get("/api/front-desk/social-connections",frontDesk,async(_req,res,next)=>{
    try{const rows=await pool.query("SELECT provider,account_name,account_info,expires_at,connected_at FROM front_desk_social_connections ORDER BY provider");res.setHeader("Cache-Control","no-store");res.json({providers:rows.rows.map(row=>({provider:row.provider,accountName:row.account_name,accountInfo:row.account_info,expiresAt:row.expires_at,connectedAt:row.connected_at}))});}catch(error){next(error);}
  });

  app.post("/api/owner/social-connections/:provider/connect",owner,async(req,res,next)=>{
    const provider=safeProvider(req.params.provider),settings=PROVIDERS[provider];
    if(!settings)return res.status(404).json({error:"This social platform is not supported for account connection."});
    if(!configured(provider))return res.status(409).json({error:`Add ${settings.clientId} and ${settings.clientSecret} to the server Environment before connecting ${settings.label}.`});
    try {
      encryptionKey();
      const state=crypto.randomBytes(32).toString("base64url"),verifier=crypto.randomBytes(48).toString("base64url"),redirectUri=callbackUrl(req,provider);
      await pool.query("DELETE FROM front_desk_social_oauth_states WHERE expires_at<NOW() OR consumed_at IS NOT NULL");
      await pool.query("INSERT INTO front_desk_social_oauth_states(state_hash,provider,initiated_by,verifier_ciphertext,expires_at) VALUES($1,$2,$3,$4,NOW()+INTERVAL '10 minutes')",[hash(state),provider,req.user.id,encrypt(verifier)]);
      const params=new URLSearchParams({client_id:process.env[settings.clientId],redirect_uri:redirectUri,response_type:"code",scope:settings.scopes.join(provider==="meta"||provider==="tiktok"?",":" "),state});
      if(provider==="tiktok"){params.set("client_key",process.env[settings.clientId]);params.delete("client_id");}
      if(provider==="youtube"){params.set("access_type","offline");params.set("prompt","consent");params.set("include_granted_scopes","true");}
      if(provider==="linkedin")params.set("state",state);
      const authorizeUrl=`${settings.authorize}?${params.toString()}`;
      res.setHeader("Cache-Control","no-store");res.json({authorizeUrl});
    }catch(error){next(error);}
  });

  app.get("/api/social/oauth/:provider/callback",async(req,res)=>{
    const provider=safeProvider(req.params.provider),settings=PROVIDERS[provider],state=clean(req.query?.state,120),code=clean(req.query?.code,3000),failure=()=>res.redirect(`${publicUrl(req,"/owner.html")}?social_connection=failed&provider=${encodeURIComponent(provider||"unknown")}#socialConnections`);
    if(!settings||!state||state.length<30)return failure();
    let oauthState;
    const client=await pool.connect();
    try {
      await client.query("BEGIN");
      const found=await client.query("SELECT state_hash,provider,initiated_by,verifier_ciphertext FROM front_desk_social_oauth_states WHERE state_hash=$1 AND provider=$2 AND consumed_at IS NULL AND expires_at>NOW() FOR UPDATE",[hash(state),provider]);
      if(!found.rowCount){await client.query("ROLLBACK");return failure();}
      oauthState=found.rows[0];
      await client.query("UPDATE front_desk_social_oauth_states SET consumed_at=NOW() WHERE state_hash=$1",[oauthState.state_hash]);
      await client.query("COMMIT");
    }catch(error){await client.query("ROLLBACK").catch(()=>{});console.warn("Social OAuth state error:",error.code||"database error");return failure();}finally{client.release();}
    try {
      if(req.query?.error||!code)return failure();
      const redirectUri=callbackUrl(req,provider),clientId=process.env[settings.clientId],clientSecret=process.env[settings.clientSecret];
      let response;
      if(provider==="meta"){
        const url=new URL(`https://graph.facebook.com/${String(process.env.SOCIAL_META_GRAPH_VERSION||"v27.0")}/oauth/access_token`);url.search=new URLSearchParams({client_id:clientId,client_secret:clientSecret,redirect_uri:redirectUri,code}).toString();
        const fetched=await fetch(url),body=await fetched.json().catch(()=>({}));if(!fetched.ok||body.error)throw new Error("Meta token exchange failed.");response=body;
      }else if(provider==="tiktok"){
        response=await postForm("https://open.tiktokapis.com/v2/oauth/token/",{client_key:clientId,client_secret:clientSecret,code,grant_type:"authorization_code",redirect_uri:redirectUri});
      }else if(provider==="youtube"){
        response=await postForm("https://oauth2.googleapis.com/token",{client_id:clientId,client_secret:clientSecret,code,grant_type:"authorization_code",redirect_uri:redirectUri});
      }else{
        response=await postForm("https://www.linkedin.com/oauth/v2/accessToken",{client_id:clientId,client_secret:clientSecret,code,grant_type:"authorization_code",redirect_uri:redirectUri});
      }
      const tokens=tokenPayload(provider,response),accessToken=String(tokens.access_token||"");
      if(!accessToken)throw new Error("The platform did not return an access token.");
      const account=await identifyAccount(provider,accessToken),secretPayload={accessToken,refreshToken:String(tokens.refresh_token||""),extra:account.secretDetail||{}},expiresIn=Number(tokens.expires_in||tokens.data?.expires_in),expiresAt=Number.isFinite(expiresIn)&&expiresIn>0?new Date(Date.now()+expiresIn*1000):null;
      const scopes=String(tokens.scope||tokens.scopes||settings.scopes.join(" ")).split(/[ ,]+/).filter(Boolean);
      const db=await pool.query(`INSERT INTO front_desk_social_connections(provider,account_id,account_name,account_info,token_ciphertext,refresh_ciphertext,granted_scopes,expires_at,connected_by,connected_at,updated_at)
        VALUES($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,NOW(),NOW()) ON CONFLICT(provider) DO UPDATE SET account_id=EXCLUDED.account_id,account_name=EXCLUDED.account_name,account_info=EXCLUDED.account_info,token_ciphertext=EXCLUDED.token_ciphertext,refresh_ciphertext=EXCLUDED.refresh_ciphertext,granted_scopes=EXCLUDED.granted_scopes,expires_at=EXCLUDED.expires_at,connected_by=EXCLUDED.connected_by,connected_at=NOW(),updated_at=NOW()`,[provider,account.id,account.name,JSON.stringify(account.detail||{}),encrypt(JSON.stringify(secretPayload)),tokens.refresh_token?encrypt(String(tokens.refresh_token)):null,scopes,expiresAt,oauthState.initiated_by]);
      await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'social-account-connected',$2)",[oauthState.initiated_by,`${provider} · ${account.name}`.slice(0,180)]);
      res.redirect(`${publicUrl(req,"/owner.html")}?social_connection=connected&provider=${encodeURIComponent(provider)}#socialConnections`);
    }catch(error){console.warn("Social account authorization failed:",provider,error.status||error.name||"platform error");res.redirect(`${publicUrl(req,"/owner.html")}?social_connection=failed&provider=${encodeURIComponent(provider)}#socialConnections`);}
  });

  app.delete("/api/owner/social-connections/:provider",owner,async(req,res,next)=>{
    const provider=safeProvider(req.params.provider);if(!provider)return res.status(404).json({error:"This social platform is not supported."});
    try{const result=await pool.query("DELETE FROM front_desk_social_connections WHERE provider=$1 RETURNING account_name",[provider]);await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'social-account-disconnected',$2)",[req.user.id,provider]);res.json({ok:true,removed:!!result.rowCount});}catch(error){next(error);}
  });
}

async function refreshSocialAuthorization(provider,refreshToken){
  const key=provider==="tiktok"?"SOCIAL_TIKTOK_CLIENT_KEY":"SOCIAL_GOOGLE_CLIENT_ID",secret=provider==="tiktok"?"SOCIAL_TIKTOK_CLIENT_SECRET":"SOCIAL_GOOGLE_CLIENT_SECRET";
  if(!process.env[key]||!process.env[secret])throw Object.assign(new Error(`Reconnect the ${provider} account in Owner; its saved authorization has expired.`),{status:409});
  const fields=provider==="tiktok"?{client_key:process.env[key],client_secret:process.env[secret],grant_type:"refresh_token",refresh_token:refreshToken}:{client_id:process.env[key],client_secret:process.env[secret],grant_type:"refresh_token",refresh_token:refreshToken};
  const response=await fetch(provider==="tiktok"?"https://open.tiktokapis.com/v2/oauth/token/":"https://oauth2.googleapis.com/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded","Cache-Control":"no-cache"},body:new URLSearchParams(fields),signal:AbortSignal.timeout(20000)});
  const body=await response.json().catch(()=>({})),tokens=provider==="tiktok"?(body.data||body):body,error=body.error;
  if(!response.ok||(error&&!(typeof error==="object"&&String(error.code||"").toLowerCase()==="ok"))||body.error_description||!tokens.access_token)throw Object.assign(new Error(`The saved ${provider} login expired. Reconnect it from Owner → School Account Connections.`),{status:409});
  return {accessToken:String(tokens.access_token),refreshToken:String(tokens.refresh_token||refreshToken),expiresIn:Number(tokens.expires_in)||7200};
}
async function readStoredSocialConnection(pool,provider){
  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    const result=await client.query("SELECT provider,account_id,account_name,account_info,token_ciphertext,refresh_ciphertext,expires_at FROM front_desk_social_connections WHERE provider=$1 FOR UPDATE",[provider]);
    if(!result.rowCount)throw Object.assign(new Error(`Connect the school ${provider} account in Owner → School Account Connections first.`),{status:409});
    const row=result.rows[0];let auth;
    try{auth=JSON.parse(decrypt(row.token_ciphertext));}catch{throw Object.assign(new Error("The saved social authorization could not be read. Reconnect the account in Owner."),{status:409});}
    const expiry=row.expires_at?new Date(row.expires_at).getTime():0,now=Date.now(),refreshable=provider==="tiktok"||provider==="youtube";
    if(refreshable&&expiry&&expiry<=now+10*60*1000){
      let refreshToken=String(auth.refreshToken||"");
      if(!refreshToken&&row.refresh_ciphertext){try{refreshToken=decrypt(row.refresh_ciphertext);}catch{}}
      if(refreshToken){
        try{
          const fresh=await refreshSocialAuthorization(provider,refreshToken);auth={...auth,accessToken:fresh.accessToken,refreshToken:fresh.refreshToken};
          const nextExpiry=new Date(now+fresh.expiresIn*1000);
          await client.query("UPDATE front_desk_social_connections SET token_ciphertext=$2,refresh_ciphertext=$3,expires_at=$4,updated_at=NOW() WHERE provider=$1",[provider,encrypt(JSON.stringify(auth)),fresh.refreshToken?encrypt(fresh.refreshToken):row.refresh_ciphertext,nextExpiry]);
          row.expires_at=nextExpiry;
        }catch(error){if(expiry<=now)throw error;}
      }else if(expiry<=now)throw Object.assign(new Error(`The saved ${provider} login expired. Reconnect it from Owner → School Account Connections.`),{status:409});
    }
    await client.query("COMMIT");return {row,auth};
  }catch(error){await client.query("ROLLBACK").catch(()=>{});throw error;}finally{client.release();}
}
module.exports={ensureSocialConnectionTables,installSocialConnectionRoutes,readStoredSocialConnection};
