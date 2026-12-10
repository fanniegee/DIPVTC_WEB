const crypto = require("node:crypto");
const path = require("node:path");
const express = require("express");

function profileKey() {
  const raw=String(process.env.STAFF_PROFILE_ENCRYPTION_KEY||"").trim();
  if(!/^[a-f0-9]{64}$/i.test(raw))throw Object.assign(new Error("Private staff profiles are not enabled yet. The Owner must configure the staff-profile encryption key on the server."),{status:503});
  return Buffer.from(raw,"hex");
}
function encryptProfile(value) {
  const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv("aes-256-gcm",profileKey(),iv),body=Buffer.concat([cipher.update(JSON.stringify(value),"utf8"),cipher.final()]);
  return `v1.${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${body.toString("base64url")}`;
}
function decryptProfile(value) {
  try{const [version,iv,tag,body]=String(value||"").split(".");if(version!=="v1")throw new Error("Unsupported profile version");const decipher=crypto.createDecipheriv("aes-256-gcm",profileKey(),Buffer.from(iv,"base64url"));decipher.setAuthTag(Buffer.from(tag,"base64url"));return JSON.parse(Buffer.concat([decipher.update(Buffer.from(body,"base64url")),decipher.final()]).toString("utf8"));}
  catch(error){if(error.status)throw error;throw Object.assign(new Error("The private staff profile could not be decrypted. Check the configured encryption key; the saved data has not been changed."),{status:503});}
}
const clean=(value,max)=>String(value??"").trim().slice(0,max);
const safeFilename=value=>path.basename(String(value||"document").replace(/[\\/]/g,"_")).replace(/[^\p{L}\p{N}._ -]/gu,"_").slice(0,255)||"document";
const setPrivate=res=>{res.setHeader("Cache-Control","private, no-store");res.setHeader("Pragma","no-cache");};

async function ensureStaffProfileTables(pool){
  await pool.query("ALTER TABLE app_users ADD COLUMN IF NOT EXISTS staff_status VARCHAR(16) NOT NULL DEFAULT 'active'");
  await pool.query("ALTER TABLE app_users DROP CONSTRAINT IF EXISTS app_users_staff_status_check");
  await pool.query("ALTER TABLE app_users ADD CONSTRAINT app_users_staff_status_check CHECK (staff_status IN ('active','suspended','disabled'))");
  await pool.query("UPDATE app_users SET staff_status=CASE WHEN active THEN 'active' ELSE 'disabled' END WHERE role NOT IN ('owner','admin','parent','student') AND staff_status='active' AND active=FALSE");
  await pool.query(`CREATE TABLE IF NOT EXISTS staff_private_profiles (
    user_id UUID PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE,
    encrypted_profile TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS staff_private_documents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
    storage_key TEXT NOT NULL UNIQUE,
    original_name VARCHAR(255) NOT NULL,
    content_type VARCHAR(100) NOT NULL,
    byte_size BIGINT NOT NULL CHECK (byte_size > 0),
    uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query("CREATE INDEX IF NOT EXISTS staff_private_documents_user_idx ON staff_private_documents(user_id,uploaded_at DESC)");
}

function installStaffProfileRoutes(app,{pool,requireRole,learningObjectUrl,mediaStorageReady}){
  const staffRoles=["owner","admin","principal","teacher","admissions","finance","content","front_desk","driver","staff"];
  async function readProfile(userId){const [profile,documents]=await Promise.all([pool.query("SELECT encrypted_profile,updated_at FROM staff_private_profiles WHERE user_id=$1",[userId]),pool.query("SELECT id,original_name,content_type,byte_size,uploaded_at FROM staff_private_documents WHERE user_id=$1 ORDER BY uploaded_at DESC",[userId])]);return{profile:profile.rowCount?decryptProfile(profile.rows[0].encrypted_profile):{},updatedAt:profile.rows[0]?.updated_at||null,documents:documents.rows};}
  app.get("/api/staff/private-profile",requireRole(...staffRoles),async(req,res,next)=>{try{setPrivate(res);res.json(await readProfile(req.user.id));}catch(error){next(error);}});
  app.put("/api/staff/private-profile",requireRole(...staffRoles),async(req,res,next)=>{const body=req.body||{},profile={healthInformation:clean(body.healthInformation,5000),qualifications:clean(body.qualifications,5000),currentAddress:clean(body.currentAddress,1000),bankName:clean(body.bankName,180),bankAccountName:clean(body.bankAccountName,180),bankAccountNumber:clean(body.bankAccountNumber,120),bankBranch:clean(body.bankBranch,180)};try{const encrypted=encryptProfile(profile);await pool.query("INSERT INTO staff_private_profiles(user_id,encrypted_profile,updated_at) VALUES($1,$2,NOW()) ON CONFLICT(user_id) DO UPDATE SET encrypted_profile=EXCLUDED.encrypted_profile,updated_at=NOW()",[req.user.id,encrypted]);await pool.query("INSERT INTO app_audit_log(user_id,action) VALUES($1,'staff-private-profile-updated')",[req.user.id]);setPrivate(res);res.json({ok:true,updatedAt:new Date().toISOString()});}catch(error){next(error);}});
  app.get("/api/admin/staff/:userId/private-profile",requireRole("owner","admin"),async(req,res,next)=>{try{const member=await pool.query("SELECT id,role FROM app_users WHERE id=$1 AND role NOT IN ('owner','admin','parent','student')",[req.params.userId]);if(!member.rowCount)return res.status(404).json({error:"Staff account not found."});await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'staff-private-profile-viewed',$2)",[req.user.id,req.params.userId]);setPrivate(res);res.json(await readProfile(req.params.userId));}catch(error){next(error);}});
  app.get("/api/admin/staff/private-profiles",requireRole("owner","admin"),async(req,res,next)=>{try{const members=await pool.query("SELECT id,email,display_name,role,role_title,section,staff_status,active FROM app_users WHERE role NOT IN ('owner','admin','parent','student') ORDER BY active DESC,display_name,email"),profiles=await Promise.all(members.rows.map(async member=>({staff:member,...await readProfile(member.id)})));await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'staff-private-profile-directory-viewed',$2)",[req.user.id,`staff:${profiles.length}`]);setPrivate(res);res.json({staff:profiles});}catch(error){next(error);}});
  app.post("/api/staff/private-profile/documents",requireRole(...staffRoles),express.raw({type:()=>true,limit:"12mb"}),async(req,res,next)=>{const buffer=req.body,type=String(req.get("content-type")||"").split(";")[0].toLowerCase(),extensions={"application/pdf":"pdf","image/jpeg":"jpg","image/png":"png"};if(!extensions[type])return res.status(415).json({error:"Upload a PDF, JPG or PNG document."});if(!Buffer.isBuffer(buffer)||!buffer.length)return res.status(400).json({error:"Choose a non-empty document to upload."});if(!mediaStorageReady())return res.status(503).json({error:"Private document storage is not configured. Ask the Owner to finish storage setup."});let key,uploaded=false;try{const id=crypto.randomUUID(),name=safeFilename(decodeURIComponent(String(req.get("x-document-name")||"staff-document").slice(0,800)));key=`staff-private/${req.user.id}/${id}.${extensions[type]}`;const response=await fetch(learningObjectUrl("PUT",key,300),{method:"PUT",headers:{"Content-Type":type},body:buffer});if(!response.ok)throw Object.assign(new Error("Private storage could not accept this document."),{status:502});uploaded=true;const saved=await pool.query("INSERT INTO staff_private_documents(user_id,storage_key,original_name,content_type,byte_size) VALUES($1,$2,$3,$4,$5) RETURNING id,original_name,content_type,byte_size,uploaded_at",[req.user.id,key,name,type,buffer.length]);await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'staff-private-document-uploaded',$2)",[req.user.id,saved.rows[0].id]);setPrivate(res);res.status(201).json({document:saved.rows[0]});}catch(error){if(uploaded&&key)await fetch(learningObjectUrl("DELETE",key,60),{method:"DELETE"}).catch(()=>{});next(error);}});
  async function sendDocument(req,res,next,admin=false){try{const ownerId=admin?String(req.params.userId):String(req.user.id),q=await pool.query("SELECT storage_key,content_type,original_name FROM staff_private_documents WHERE id=$1 AND user_id=$2",[req.params.documentId,ownerId]);if(!q.rowCount)return res.status(404).json({error:"Staff document not found."});setPrivate(res);res.redirect(302,learningObjectUrl("GET",q.rows[0].storage_key,60).href);}catch(error){next(error);}}
  app.get("/api/staff/private-profile/documents/:documentId",requireRole(...staffRoles),(req,res,next)=>sendDocument(req,res,next,false));
  app.get("/api/admin/staff/:userId/private-profile/documents/:documentId",requireRole("owner","admin"),(req,res,next)=>sendDocument(req,res,next,true));
}

module.exports={installStaffProfileRoutes,ensureStaffProfileTables};
