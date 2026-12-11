const express = require("express");
const crypto = require("node:crypto");
const {publishSocialCampaign,checkSocialPublish,getTikTokCreatorInfo}=require('./social-publishing');

const CHANNELS = [
  ["Facebook", "dipvtc_site_facebook", "https://www.facebook.com/"],
  ["WhatsApp", "dipvtc_site_whatsapp", "https://www.whatsapp.com/"],
  ["Instagram", "dipvtc_site_instagram", "https://www.instagram.com/"],
  ["TikTok", "dipvtc_site_tiktok", "https://www.tiktok.com/"],
  ["YouTube", "dipvtc_site_youtube", "https://www.youtube.com/"],
  ["X", "dipvtc_site_x", "https://x.com/"],
  ["LinkedIn", "dipvtc_site_linkedin", "https://www.linkedin.com/"],
  ["Telegram", "dipvtc_site_telegram", "https://telegram.org/"],
  ["Threads", "dipvtc_site_threads", "https://www.threads.net/"],
  ["Pinterest", "dipvtc_site_pinterest", "https://www.pinterest.com/"]
];
const STATUS = ["draft", "awaiting_review", "changes_requested", "approved", "published"];
const clean = (value, max) => String(value ?? "").trim().slice(0, max);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function httpsUrl(value, {optional = false, relative = false} = {}) {
  const text = clean(value, 2000);
  if (!text && optional) return "";
  if (relative && (/^\/assets\/[\w./ -]+$/i.test(text)||/^\/api\/front-desk\/marketing\/media\/[0-9a-f-]{36}\/download$/i.test(text))) return text;
  try { const url = new URL(text); return url.protocol === "https:" ? url.href : null; }
  catch { return null; }
}

function decode(value) {
  let result = value;
  for (let i = 0; typeof result === "string" && i < 2; i++) {
    try { result = JSON.parse(result); } catch { break; }
  }
  return result;
}

async function ensureMarketingTables(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS front_desk_marketing_campaigns (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      title VARCHAR(180) NOT NULL,
      objective VARCHAR(60) NOT NULL,
      audience VARCHAR(180) NOT NULL,
      channel VARCHAR(32) NOT NULL,
      headline VARCHAR(180) NOT NULL DEFAULT '',
      caption TEXT NOT NULL,
      call_to_action VARCHAR(240) NOT NULL DEFAULT '',
      media_url TEXT NOT NULL DEFAULT '',
      scheduled_at TIMESTAMPTZ,
      status VARCHAR(24) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','awaiting_review','changes_requested','approved','published')),
      submitted_by UUID REFERENCES app_users(id) ON DELETE SET NULL,
      reviewed_by UUID REFERENCES app_users(id) ON DELETE SET NULL,
      reviewed_at TIMESTAMPTZ,
      review_note TEXT NOT NULL DEFAULT '',
      published_url TEXT NOT NULL DEFAULT '',
      published_at TIMESTAMPTZ,
      lead_count INTEGER NOT NULL DEFAULT 0 CHECK (lead_count >= 0),
      result_note TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE front_desk_marketing_campaigns ADD COLUMN IF NOT EXISTS platform_provider VARCHAR(24);
    ALTER TABLE front_desk_marketing_campaigns ADD COLUMN IF NOT EXISTS platform_publish_id TEXT;
    ALTER TABLE front_desk_marketing_campaigns ADD COLUMN IF NOT EXISTS platform_post_id TEXT;
    ALTER TABLE front_desk_marketing_campaigns ADD COLUMN IF NOT EXISTS platform_status VARCHAR(24);
    ALTER TABLE front_desk_marketing_campaigns ADD COLUMN IF NOT EXISTS publish_error TEXT NOT NULL DEFAULT '';
    CREATE INDEX IF NOT EXISTS front_desk_campaign_status_idx ON front_desk_marketing_campaigns(status, scheduled_at, updated_at DESC);
    CREATE TABLE IF NOT EXISTS front_desk_marketing_assets (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      campaign_id UUID NOT NULL REFERENCES front_desk_marketing_campaigns(id) ON DELETE CASCADE,
      storage_key TEXT NOT NULL UNIQUE,
      original_name VARCHAR(255) NOT NULL,
      content_type VARCHAR(100) NOT NULL,
      byte_size BIGINT NOT NULL CHECK (byte_size > 0),
      uploaded_by UUID REFERENCES app_users(id) ON DELETE SET NULL,
      is_current BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE front_desk_marketing_assets ADD COLUMN IF NOT EXISTS duration_seconds DOUBLE PRECISION;
    CREATE INDEX IF NOT EXISTS front_desk_marketing_assets_campaign_idx ON front_desk_marketing_assets(campaign_id, created_at DESC);
  `);
}

function installMarketingRoutes(app, {pool, requireRole, learningObjectUrl, mediaStorageReady}) {
  const desk = requireRole("front_desk", "owner", "admin");
  const review = requireRole("principal", "owner", "admin");
  const view = requireRole("front_desk", "principal", "owner", "admin");

  async function campaign(id) {
    if (!uuid.test(id)) return null;
    const result = await pool.query(`SELECT c.*,u.display_name AS author_name,r.display_name AS reviewer_name
      FROM front_desk_marketing_campaigns c LEFT JOIN app_users u ON u.id=c.submitted_by
      LEFT JOIN app_users r ON r.id=c.reviewed_by WHERE c.id=$1`, [id]);
    return result.rows[0] || null;
  }

  app.get("/api/front-desk/marketing", view, async (req, res, next) => {
    try {
      const keys = [...CHANNELS.map(([, key]) => key), "dipvtc_staff_role_assignments"];
      const [saved, campaigns] = await Promise.all([
        pool.query("SELECT state_key,value FROM site_state WHERE state_key=ANY($1::text[])", [keys]),
        pool.query(`SELECT c.*,u.display_name AS author_name,r.display_name AS reviewer_name
          FROM front_desk_marketing_campaigns c LEFT JOIN app_users u ON u.id=c.submitted_by
          LEFT JOIN app_users r ON r.id=c.reviewed_by
          ORDER BY CASE c.status WHEN 'awaiting_review' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END,
          c.scheduled_at NULLS LAST,c.updated_at DESC LIMIT 200`)
      ]);
      const values = new Map(saved.rows.map(row => [row.state_key, decode(row.value)]));
      const assignments = values.get("dipvtc_staff_role_assignments") || {};
      const assignedNames = Array.isArray(assignments[String(req.user.email || "").toLowerCase()]) ? assignments[String(req.user.email || "").toLowerCase()].map(name => String(name).toLowerCase()) : [];
      const channels = CHANNELS.map(([name, key, home]) => {
        const raw = values.get(key);
        const candidate = Array.isArray(raw) ? raw[0] : raw && typeof raw === "object" ? raw.url || raw.link || "" : raw;
        const profileUrl = httpsUrl(candidate, {optional:true}) || "";
        return {name, profileUrl, homeUrl:home, configured:!!profileUrl};
      });
      const ownRole = String(req.user.role || "").toLowerCase();
      const roleTitle = String(req.user.role_title || "").toLowerCase();
      const canReview = ["principal", "admin", "owner"].includes(ownRole) || roleTitle.includes("principal") || assignedNames.some(name => name === "principal");
      res.setHeader("Cache-Control", "no-store");
      res.json({channels, campaigns:campaigns.rows, canReview, canCreate:["front_desk","admin","owner"].includes(ownRole) || roleTitle.includes("front desk") || assignedNames.includes("front desk"), canPublish:ownRole === "front_desk" || roleTitle.includes("front desk") || assignedNames.includes("front desk"),mediaUploadsEnabled:!!mediaStorageReady(),mediaMaxUploadMb:Math.max(1,Math.min(25,Number(process.env.MEDIA_MAX_UPLOAD_MB)||25))});
    } catch (error) { next(error); }
  });

  app.get("/api/front-desk/marketing/weekly-task",desk,async(req,res,next)=>{
    try{const result=await pool.query(`SELECT (date_trunc('week',NOW() AT TIME ZONE 'Africa/Johannesburg'))::date AS week_start,((date_trunc('week',NOW() AT TIME ZONE 'Africa/Johannesburg')+INTERVAL '6 days'))::date AS week_end,(SELECT COUNT(*)::int FROM front_desk_marketing_campaigns c WHERE c.submitted_by=$1 AND c.created_at>=((date_trunc('week',NOW() AT TIME ZONE 'Africa/Johannesburg')) AT TIME ZONE 'Africa/Johannesburg') AND c.created_at<((date_trunc('week',NOW() AT TIME ZONE 'Africa/Johannesburg')+INTERVAL '1 week') AT TIME ZONE 'Africa/Johannesburg')) AS campaigns`,[req.user.id]);const row=result.rows[0]||{},campaigns=Number(row.campaigns||0),target=3;setHeader(res);res.json({weekStart:row.week_start,weekEnd:row.week_end,campaigns,target,completed:campaigns>=target});}catch(error){next(error);}
  });

  app.get("/api/front-desk/marketing/tiktok-creator-info",desk,async(req,res,next)=>{
    try{res.setHeader("Cache-Control","no-store");res.json(await getTikTokCreatorInfo(pool));}catch(error){next(error);}
  });

  app.post("/api/front-desk/marketing/campaigns", desk, async (req, res, next) => {
    const title=clean(req.body?.title,180),objective=clean(req.body?.objective,60),audience=clean(req.body?.audience,180),channel=clean(req.body?.channel,32),headline=clean(req.body?.headline,180),caption=clean(req.body?.caption,5000),cta=clean(req.body?.callToAction,240),media=httpsUrl(req.body?.mediaUrl,{optional:true,relative:true}),scheduled=clean(req.body?.scheduledAt,40),status=String(req.body?.submitForReview) === "true" ? "awaiting_review" : "draft";
    if(title.length<3||!objective||!audience||!CHANNELS.some(item=>item[0]===channel)||caption.length<5||media===null||(scheduled&&Number.isNaN(Date.parse(scheduled))))return res.status(400).json({error:"Complete the campaign title, goal, audience, channel and message. Use an HTTPS media link or a school asset under /assets/."});
    try {
      const result=await pool.query(`INSERT INTO front_desk_marketing_campaigns(title,objective,audience,channel,headline,caption,call_to_action,media_url,scheduled_at,status,submitted_by)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,[title,objective,audience,channel,headline,caption,cta,media,scheduled||null,status,req.user.id]);
      await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'marketing-campaign-created',$2)",[req.user.id,`${result.rows[0].id} · ${title}`.slice(0,160)]);
      res.status(201).json({ok:true,id:result.rows[0].id,status});
    } catch(error) { next(error); }
  });

  app.patch("/api/front-desk/marketing/campaigns/:id", desk, async (req,res,next) => {
    try{
      const row=await campaign(String(req.params.id||""));
      if(!row)return res.status(404).json({error:"Campaign not found."});
      if(!["draft","changes_requested"].includes(row.status))return res.status(409).json({error:"Only a draft or returned campaign can be edited."});
      const title=clean(req.body?.title,180),objective=clean(req.body?.objective,60),audience=clean(req.body?.audience,180),channel=clean(req.body?.channel,32),headline=clean(req.body?.headline,180),caption=clean(req.body?.caption,5000),cta=clean(req.body?.callToAction,240),media=httpsUrl(req.body?.mediaUrl,{optional:true,relative:true}),scheduled=clean(req.body?.scheduledAt,40),status=String(req.body?.submitForReview)==="true"?"awaiting_review":"draft";
      if(title.length<3||!objective||!audience||!CHANNELS.some(item=>item[0]===channel)||caption.length<5||media===null||(scheduled&&Number.isNaN(Date.parse(scheduled))))return res.status(400).json({error:"Complete the campaign title, goal, audience, channel and message. Use an HTTPS media link or a school asset under /assets/."});
      await pool.query(`UPDATE front_desk_marketing_campaigns SET title=$2,objective=$3,audience=$4,channel=$5,headline=$6,caption=$7,call_to_action=$8,media_url=$9,scheduled_at=$10,status=$11,
        reviewed_by=CASE WHEN $11::varchar='awaiting_review'::varchar THEN NULL ELSE reviewed_by END,reviewed_at=CASE WHEN $11::varchar='awaiting_review'::varchar THEN NULL ELSE reviewed_at END,review_note=CASE WHEN $11::varchar='awaiting_review'::varchar THEN '' ELSE review_note END,updated_at=NOW() WHERE id=$1`,[row.id,title,objective,audience,channel,headline,caption,cta,media,scheduled||null,status]);await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'marketing-campaign-updated',$2)",[req.user.id,`${row.id} · ${status}`]);res.json({ok:true,status});
    }catch(error){next(error);}
  });

  app.post("/api/front-desk/marketing/campaigns/:id/media", desk, express.raw({type:()=>true,limit:`${Math.max(1,Math.min(25,Number(process.env.MEDIA_MAX_UPLOAD_MB)||25))}mb`}), async(req,res,next)=>{
    const campaignId=String(req.params.id||""),buffer=req.body,type=String(req.get("content-type")||"").split(";")[0].toLowerCase(),rawDuration=Number(req.get("x-media-duration")),durationSeconds=Number.isFinite(rawDuration)&&rawDuration>0?rawDuration:null;
    if(!uuid.test(campaignId)||!Buffer.isBuffer(buffer)||!buffer.length)return res.status(400).json({error:"Choose a non-empty image or video to attach."});
    const extensions={"image/jpeg":"jpg","image/png":"png","image/webp":"webp","image/gif":"gif","video/mp4":"mp4","video/webm":"webm","video/quicktime":"mov"};
    if(!extensions[type])return res.status(415).json({error:"Use a JPG, PNG, WebP, GIF, MP4, WebM or MOV file."});
    const maxBytes=Math.max(1,Math.min(25,Number(process.env.MEDIA_MAX_UPLOAD_MB)||25))*1024*1024;
    if(buffer.length>maxBytes)return res.status(413).json({error:"This file exceeds the configured media upload limit."});
    if(!mediaStorageReady())return res.status(503).json({error:"School media storage is not ready. Ask the Owner to configure the school media bucket."});
    let key,uploaded=false;
    try{
      const found=await pool.query("SELECT id,status FROM front_desk_marketing_campaigns WHERE id=$1",[campaignId]);
      if(!found.rowCount)return res.status(404).json({error:"Campaign not found."});
      if(!["draft","changes_requested"].includes(found.rows[0].status))return res.status(409).json({error:"Only a draft or returned campaign can receive new media."});
      const rawName=String(req.get("x-media-name")||"campaign-media");let original=rawName;try{original=decodeURIComponent(rawName)}catch{}original=original.split(/[\\/]/).pop().replace(/[^\p{L}\p{N}._ -]/gu,"_").slice(0,255)||"campaign-media";
      key=`learning/marketing/${campaignId}/${crypto.randomUUID()}.${extensions[type]}`;
      const put=await fetch(learningObjectUrl("PUT",key,300),{method:"PUT",headers:{"Content-Type":type},body:buffer});
      if(!put.ok)throw Object.assign(new Error("The school media bucket rejected this upload. Check its access settings."),{status:502});uploaded=true;
      const client=await pool.connect();let asset;
      try{await client.query("BEGIN");const locked=await client.query("SELECT status FROM front_desk_marketing_campaigns WHERE id=$1 FOR UPDATE",[campaignId]);if(!locked.rowCount||!["draft","changes_requested"].includes(locked.rows[0].status))throw Object.assign(new Error("This campaign changed status during upload. Refresh and try again."),{status:409});await client.query("UPDATE front_desk_marketing_assets SET is_current=FALSE WHERE campaign_id=$1 AND is_current=TRUE",[campaignId]);asset=await client.query("INSERT INTO front_desk_marketing_assets(campaign_id,storage_key,original_name,content_type,byte_size,uploaded_by,duration_seconds) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,original_name,content_type,byte_size,created_at",[campaignId,key,original,type,buffer.length,req.user.id,durationSeconds]);const mediaUrl=`/api/front-desk/marketing/media/${asset.rows[0].id}/download`;await client.query("UPDATE front_desk_marketing_campaigns SET media_url=$2,updated_at=NOW() WHERE id=$1",[campaignId,mediaUrl]);await client.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'marketing-media-uploaded',$2)",[req.user.id,`${campaignId} · ${asset.rows[0].id}`]);await client.query("COMMIT")}catch(error){await client.query("ROLLBACK").catch(()=>{});throw error}finally{client.release()}
      res.status(201).json({asset:asset.rows[0],mediaUrl:`/api/front-desk/marketing/media/${asset.rows[0].id}/download`});
    }catch(error){if(uploaded&&key){try{await fetch(learningObjectUrl("DELETE",key,60),{method:"DELETE"})}catch{}}next(error)}
  });

  app.get("/api/front-desk/marketing/media/:id/download",view,async(req,res,next)=>{
    try{if(!uuid.test(String(req.params.id||"")))return res.status(400).send("Invalid campaign media.");const result=await pool.query("SELECT a.storage_key,a.original_name,a.content_type,a.byte_size FROM front_desk_marketing_assets a JOIN front_desk_marketing_campaigns c ON c.id=a.campaign_id WHERE a.id=$1 AND a.is_current=TRUE",[req.params.id]);if(!result.rowCount)return res.status(404).send("Campaign media was not found.");const asset=result.rows[0],upstream=await fetch(learningObjectUrl("GET",asset.storage_key,300));if(!upstream.ok||!upstream.body)throw Object.assign(new Error("The media file could not be retrieved from school storage."),{status:502});const safeName=asset.original_name.replace(/[\r\n"\\]/g,"_");res.setHeader("Cache-Control","private, no-store");res.setHeader("X-Content-Type-Options","nosniff");res.setHeader("Content-Type",asset.content_type);res.setHeader("Content-Length",String(asset.byte_size));res.setHeader("Content-Disposition",`attachment; filename="${safeName.replace(/[^\x20-\x7E]/g,"_")}"; filename*=UTF-8''${encodeURIComponent(safeName)}`);require("node:stream").Readable.fromWeb(upstream.body).on("error",next).pipe(res)}catch(error){next(error)}
  });

  app.post("/api/front-desk/marketing/campaigns/:id/review", review, async(req,res,next)=>{
    const id=String(req.params.id||""),status=clean(req.body?.status,24),note=clean(req.body?.note,2000);
    if(!uuid.test(id)||!['approved','changes_requested'].includes(status)||(status==='changes_requested'&&note.length<3))return res.status(400).json({error:"Choose approval or request changes; include a short reason when returning a campaign."});
    try{const result=await pool.query(`UPDATE front_desk_marketing_campaigns SET status=$2,reviewed_by=$3,reviewed_at=NOW(),review_note=$4,updated_at=NOW() WHERE id=$1 AND status='awaiting_review' RETURNING id,title`,[id,status,req.user.id,note]);if(!result.rowCount)return res.status(409).json({error:"This campaign is no longer awaiting review. Refresh the list."});await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'marketing-campaign-reviewed',$2)",[req.user.id,`${id} · ${status}`]);res.json({ok:true,status});}catch(error){next(error);}
  });

  async function campaignMediaForPublishing(item,req,provider){
    const raw=String(item.media_url||"").trim();if(!raw)return null;
    let url="",contentType="",requiresDownload=false,durationSeconds=null;
    const privateMatch=raw.match(/^\/api\/front-desk\/marketing\/media\/([0-9a-f-]{36})\/download$/i);
    if(privateMatch){const found=await pool.query("SELECT storage_key,content_type,byte_size,duration_seconds FROM front_desk_marketing_assets WHERE id=$1 AND campaign_id=$2 AND is_current=TRUE",[privateMatch[1],item.id]);if(!found.rowCount)throw Object.assign(new Error("The campaign’s saved media could not be found."),{status:404});const asset=found.rows[0];contentType=String(asset.content_type||"").toLowerCase();url=String(learningObjectUrl("GET",asset.storage_key,600));requiresDownload=provider==="tiktok"||provider==="youtube";durationSeconds=Number(asset.duration_seconds)||null;if(requiresDownload&&Number(asset.byte_size)>25*1024*1024)throw Object.assign(new Error("TikTok and YouTube campaign video uploads must be 25 MB or smaller. Reduce the video size and upload it again."),{status:413});
    }else if(raw.startsWith("/assets/")){if(provider==="youtube")throw Object.assign(new Error("For YouTube direct publishing, upload the video to this campaign from the school portal."),{status:400});const base=String(process.env.PUBLIC_BASE_URL||"https://www.dipvtc.com").replace(/\/+$/g,"");url=new URL(raw,base).toString();contentType=/\.(mp4|mov|webm)(?:[?#]|$)/i.test(raw)?"video/mp4":/\.(jpg|jpeg|png|webp|gif)(?:[?#]|$)/i.test(raw)?"image/jpeg":"application/octet-stream";requiresDownload=provider==="tiktok";
    }else{url=httpsUrl(raw);if(!url)throw Object.assign(new Error("Campaign media must use a public HTTPS link or uploaded school media."),{status:400});if(provider==="youtube")throw Object.assign(new Error("For YouTube direct publishing, upload the video to this campaign from the school portal."),{status:400});contentType=/\.(mp4|mov|webm)(?:[?#]|$)/i.test(url)?"video/mp4":/\.(jpg|jpeg|png|webp|gif)(?:[?#]|$)/i.test(url)?"image/jpeg":"application/octet-stream";if(provider==="tiktok")throw Object.assign(new Error("For TikTok, upload the video to the campaign from this portal so it can be securely sent to TikTok."),{status:400});}
    const media={url,contentType,buffer:null,durationSeconds};if(requiresDownload){const upstream=await fetch(url,{signal:AbortSignal.timeout(30000)});if(!upstream.ok)throw Object.assign(new Error("The campaign video could not be read from school storage."),{status:502});const actualType=String(upstream.headers.get("content-type")||contentType).split(";")[0].toLowerCase();if(!actualType.startsWith("video/"))throw Object.assign(new Error("TikTok and YouTube direct publishing require an uploaded video."),{status:415});const bytes=Buffer.from(await upstream.arrayBuffer());if(!bytes.length||bytes.length>25*1024*1024)throw Object.assign(new Error("Campaign video uploads must be between 1 byte and 25 MB."),{status:413});media.contentType=actualType;media.buffer=bytes;}
    return media;
  }
  app.post("/api/front-desk/marketing/campaigns/:id/publish", desk, async(req,res,next)=>{
    const id=String(req.params.id||"");if(!uuid.test(id))return res.status(400).json({error:"Invalid campaign."});
    const channelResult=await pool.query("SELECT channel FROM front_desk_marketing_campaigns WHERE id=$1",[id]);if(!channelResult.rowCount)return res.status(404).json({error:"Campaign not found."});
    const channel=channelResult.rows[0].channel;if(channel==="Facebook")return res.status(409).json({error:"Facebook campaigns are posted manually. Open the school Page from the approved campaign and paste the prepared campaign text."});const provider=channel==="Instagram"?"meta":channel==="TikTok"?"tiktok":channel==="YouTube"?"youtube":"";if(!provider)return res.status(409).json({error:"Direct publishing is available for Instagram, TikTok and YouTube campaigns."});
    const started=await pool.query("UPDATE front_desk_marketing_campaigns SET platform_provider=$2,platform_status='submitting',publish_error='',updated_at=NOW() WHERE id=$1 AND status='approved' AND (platform_status IS NULL OR platform_status IN ('failed','')) RETURNING *",[id,provider]);
    if(!started.rowCount){const current=await pool.query("SELECT status,platform_status FROM front_desk_marketing_campaigns WHERE id=$1",[id]);if(!current.rowCount)return res.status(404).json({error:"Campaign not found."});const reason=current.rows[0].status!=="approved"?"Management must approve this campaign before it can be published.":"This campaign is already being published or has been published. Refresh its status instead of sending it twice.";return res.status(409).json({error:reason});}
    try{const item=started.rows[0],media=await campaignMediaForPublishing(item,req,provider),result=await publishSocialCampaign({pool,campaign:item,media,platformOptions:req.body?.tiktokOptions});
      if(result.status==="published"){await pool.query("UPDATE front_desk_marketing_campaigns SET status='published',platform_status='published',platform_publish_id=NULL,platform_post_id=$2,published_url=$3,published_at=NOW(),publish_error='',updated_at=NOW() WHERE id=$1",[id,result.postId||null,result.url||""]);await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'marketing-campaign-published-directly',$2)",[req.user.id,`${id} · ${provider}`]);return res.json({ok:true,status:"published",publishedUrl:result.url||"",postId:result.postId||""});}
      await pool.query("UPDATE front_desk_marketing_campaigns SET platform_status='processing',platform_publish_id=$2,publish_error='',updated_at=NOW() WHERE id=$1",[id,result.publishId]);await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'marketing-campaign-publishing',$2)",[req.user.id,`${id} · ${provider}`]);return res.json({ok:true,status:"processing"});
    }catch(error){const message=clean(error.message||"The platform could not publish this campaign.",360);await pool.query("UPDATE front_desk_marketing_campaigns SET platform_status='failed',publish_error=$2,updated_at=NOW() WHERE id=$1",[id,message]);next(error);}
  });
  app.post("/api/front-desk/marketing/campaigns/:id/publish-status",desk,async(req,res,next)=>{
    const id=String(req.params.id||"");if(!uuid.test(id))return res.status(400).json({error:"Invalid campaign."});
    try{const found=await pool.query("SELECT platform_provider,platform_publish_id,platform_status,status FROM front_desk_marketing_campaigns WHERE id=$1",[id]);if(!found.rowCount)return res.status(404).json({error:"Campaign not found."});const row=found.rows[0];if(row.platform_status!=="processing"||!row.platform_publish_id)return res.status(409).json({error:"This campaign has no pending platform post."});
      const result=await checkSocialPublish({pool,provider:row.platform_provider,publishId:row.platform_publish_id});
      if(result.status==="published"){await pool.query("UPDATE front_desk_marketing_campaigns SET status='published',platform_status='published',platform_publish_id=NULL,platform_post_id=$2,published_url=$3,published_at=NOW(),publish_error='',updated_at=NOW() WHERE id=$1",[id,result.postId||null,result.url||""]);await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'marketing-campaign-published-directly',$2)",[req.user.id,`${id} · ${row.platform_provider}`]);return res.json({ok:true,status:"published",publishedUrl:result.url||""});}
      if(result.status==="failed"){const message=clean(result.error||"The platform reported that the post failed.",360);await pool.query("UPDATE front_desk_marketing_campaigns SET platform_status='failed',publish_error=$2,platform_publish_id=NULL,updated_at=NOW() WHERE id=$1",[id,message]);return res.status(502).json({error:message});}
      return res.json({ok:true,status:"processing"});
    }catch(error){next(error);}
  });
  app.patch("/api/front-desk/marketing/campaigns/:id/results", desk, async(req,res,next)=>{
    const id=String(req.params.id||""),count=Number(req.body?.leadCount),note=clean(req.body?.resultNote,2000);
    if(!uuid.test(id)||!Number.isInteger(count)||count<0||count>1000000)return res.status(400).json({error:"Enter a whole number of enquiries or leads attributed to this campaign."});
    try{const result=await pool.query("UPDATE front_desk_marketing_campaigns SET lead_count=$2,result_note=$3,updated_at=NOW() WHERE id=$1 AND status='published' RETURNING id",[id,count,note]);if(!result.rowCount)return res.status(409).json({error:"Record results after the campaign is published."});await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'marketing-campaign-results-updated',$2)",[req.user.id,`${id} · ${count} leads`]);res.json({ok:true});}catch(error){next(error);}
  });
}

module.exports = {ensureMarketingTables, installMarketingRoutes};
