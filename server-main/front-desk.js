const CATEGORIES = ["General", "Staff update", "Admissions", "Finance / Fees", "Academic", "Learner Welfare", "Transport", "Timetable", "Facilities / Safety", "Other"];
const DESTINATIONS = ["Admissions Office", "Finance Office", "Principal", "Academic Office / Teacher", "Transport Office", "Facilities / Safety", "Website / Content Office", "General Office"];
const PRIORITIES = ["Low", "Normal", "High", "Urgent"];
const CASE_STATUSES = ["New", "Routed", "Waiting for family", "Waiting for office", "Resolved", "Closed"];
const VISIT_STATUSES = ["Scheduled", "Arrived", "Completed", "Cancelled"];
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const clean = (value, max = 1000) => String(value ?? "").trim().slice(0, max);
const emailOk = value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "")) && String(value).length <= 254;
const setHeader = res => res.setHeader("Cache-Control", "no-store");

async function ensureFrontDeskTables(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS front_desk_cases (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      source VARCHAR(24) NOT NULL CHECK (source IN ('website','walk-in','phone','email','whatsapp')),
      website_enquiry_id UUID UNIQUE REFERENCES website_enquiries(id) ON DELETE SET NULL,
      full_name VARCHAR(180) NOT NULL,
      email VARCHAR(254) NOT NULL DEFAULT '',
      phone VARCHAR(48) NOT NULL DEFAULT '',
      topic VARCHAR(180) NOT NULL,
      details TEXT NOT NULL DEFAULT '',
      category VARCHAR(60) NOT NULL DEFAULT 'General',
      destination VARCHAR(100) NOT NULL DEFAULT 'General Office',
      priority VARCHAR(16) NOT NULL DEFAULT 'Normal' CHECK (priority IN ('Low','Normal','High','Urgent')),
      status VARCHAR(32) NOT NULL DEFAULT 'New' CHECK (status IN ('New','Routed','Waiting for family','Waiting for office','Resolved','Closed')),
      assigned_to UUID REFERENCES app_users(id) ON DELETE SET NULL,
      follow_up_at TIMESTAMPTZ,
      internal_notes TEXT NOT NULL DEFAULT '',
      created_by UUID REFERENCES app_users(id) ON DELETE SET NULL,
      updated_by UUID REFERENCES app_users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE front_desk_cases DROP CONSTRAINT IF EXISTS front_desk_cases_source_check;
    ALTER TABLE front_desk_cases ADD CONSTRAINT front_desk_cases_source_check CHECK (source IN ('website','walk-in','phone','email','whatsapp','staff'));
    CREATE INDEX IF NOT EXISTS front_desk_cases_status_idx ON front_desk_cases(status, priority, created_at DESC);
    CREATE INDEX IF NOT EXISTS front_desk_cases_followup_idx ON front_desk_cases(follow_up_at) WHERE follow_up_at IS NOT NULL;
    CREATE TABLE IF NOT EXISTS front_desk_visits (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      full_name VARCHAR(180) NOT NULL,
      organization VARCHAR(180) NOT NULL DEFAULT '',
      phone VARCHAR(48) NOT NULL DEFAULT '',
      email VARCHAR(254) NOT NULL DEFAULT '',
      purpose TEXT NOT NULL,
      destination VARCHAR(100) NOT NULL DEFAULT 'General Office',
      staff_to_see UUID REFERENCES app_users(id) ON DELETE SET NULL,
      appointment_at TIMESTAMPTZ,
      status VARCHAR(16) NOT NULL DEFAULT 'Arrived' CHECK (status IN ('Scheduled','Arrived','Completed','Cancelled')),
      checked_in_at TIMESTAMPTZ,
      checked_out_at TIMESTAMPTZ,
      notes TEXT NOT NULL DEFAULT '',
      logged_by UUID REFERENCES app_users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS front_desk_visits_status_idx ON front_desk_visits(status, appointment_at, created_at DESC);
    CREATE TABLE IF NOT EXISTS front_desk_case_updates (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      case_id UUID NOT NULL REFERENCES front_desk_cases(id) ON DELETE CASCADE,
      from_user UUID REFERENCES app_users(id) ON DELETE SET NULL,
      from_office VARCHAR(100) NOT NULL,
      to_office VARCHAR(100) NOT NULL,
      message TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS front_desk_case_updates_thread_idx ON front_desk_case_updates(case_id,created_at);
    CREATE TABLE IF NOT EXISTS front_desk_email_log (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      case_id UUID NOT NULL REFERENCES front_desk_cases(id) ON DELETE CASCADE,
      to_email VARCHAR(254) NOT NULL,
      subject VARCHAR(180) NOT NULL,
      body TEXT NOT NULL,
      status VARCHAR(16) NOT NULL CHECK (status IN ('queued','sent','failed')),
      provider_message_id VARCHAR(240),
      error_message TEXT NOT NULL DEFAULT '',
      sent_by UUID REFERENCES app_users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      sent_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS front_desk_email_log_case_idx ON front_desk_email_log(case_id, created_at DESC);
  `);
}

function installFrontDeskRoutes(app, { pool, requireRole, mailer }) {
  const deskAccess = requireRole("front_desk", "owner", "admin");
  const officeAccess = requireRole("front_desk", "admissions", "finance", "principal", "teacher", "driver", "content", "owner", "admin");
  async function officeDestinations(user) {
    const roleCodes=new Set([String(user.role||"").toLowerCase()]);
    const result=await pool.query("SELECT value FROM site_state WHERE state_key='dipvtc_staff_role_assignments'");
    let assignments=result.rows[0]?.value??{};if(typeof assignments==="string"){try{assignments=JSON.parse(assignments)}catch{assignments={}}}
    const names=Array.isArray(assignments?.[String(user.email||"").toLowerCase()])?assignments[String(user.email||"").toLowerCase()]:[];
    for(const name of names){const normalized=String(name).toLowerCase();if(normalized.includes("admission"))roleCodes.add("admissions");if(normalized.includes("finance")||normalized.includes("fees"))roleCodes.add("finance");if(normalized==="principal")roleCodes.add("principal");if(normalized.includes("driver"))roleCodes.add("driver");if(normalized.includes("content"))roleCodes.add("content");if(normalized.includes("front desk"))roleCodes.add("front_desk");}
    const destinations=[];if(roleCodes.has("front_desk"))destinations.push("Front Desk");if(roleCodes.has("admissions"))destinations.push("Admissions Office");if(roleCodes.has("finance"))destinations.push("Finance Office");if(roleCodes.has("principal"))destinations.push("Principal","Facilities / Safety","General Office");if(roleCodes.has("teacher"))destinations.push("Academic Office / Teacher");if(roleCodes.has("content"))destinations.push("Website / Content Office");if(roleCodes.has("driver"))destinations.push("Transport Office");return [...new Set(destinations)];
  }
  async function canAccessCase(user, record) {
    const role=String(user.role||"").toLowerCase();if(["owner","admin","front_desk"].includes(role))return true;
    const destinations=await officeDestinations(user);return destinations.includes("Front Desk")||destinations.includes(record.destination)||String(record.assigned_to||"")===String(user.id||"");
  }

  app.get("/api/office-communications", officeAccess, async(req,res,next)=>{
    try{const destinations=await officeDestinations(req.user),full=["owner","admin","front_desk"].includes(String(req.user.role||"").toLowerCase())||destinations.includes("Front Desk");if(!full&&!destinations.length)return res.json({cases:[],office:"No office destination assigned"});
      await pool.query(`INSERT INTO front_desk_cases(id,source,website_enquiry_id,full_name,email,topic,details,category,destination,priority,status,created_at,updated_at) SELECT e.id,'website',e.id,e.full_name,e.email,e.course,e.message,'General','General Office','Normal','New',e.created_at,e.created_at FROM website_enquiries e ON CONFLICT(website_enquiry_id) DO UPDATE SET full_name=EXCLUDED.full_name,email=EXCLUDED.email,topic=EXCLUDED.topic,details=EXCLUDED.details`);
      const result=await pool.query(`SELECT c.id,c.source,c.full_name,c.email,c.phone,c.topic,c.details,c.category,c.destination,c.priority,c.status,c.follow_up_at,c.created_at,
        assigned.id AS assigned_id,assigned.display_name AS assigned_name,
        (SELECT json_agg(json_build_object('id',u.id,'fromOffice',u.from_office,'toOffice',u.to_office,'message',u.message,'createdAt',u.created_at,'author',author.display_name) ORDER BY u.created_at)
          FROM front_desk_case_updates u LEFT JOIN app_users author ON author.id=u.from_user WHERE u.case_id=c.id) AS updates
        FROM front_desk_cases c LEFT JOIN app_users assigned ON assigned.id=c.assigned_to
        WHERE c.status NOT IN ('Resolved','Closed') AND ($1::boolean OR c.destination=ANY($2::text[]) OR c.assigned_to=$3)
        ORDER BY CASE c.priority WHEN 'Urgent' THEN 0 WHEN 'High' THEN 1 ELSE 2 END,c.created_at DESC LIMIT 150`,[full,destinations,req.user.id]);
      setHeader(res);res.json({cases:result.rows,office:full?"All offices":destinations.join(", ")||"Assigned cases only",destinations});
    }catch(error){next(error)}
  });

  app.post("/api/front-desk/cases/:id/updates", officeAccess, async(req,res,next)=>{
    const id=String(req.params.id||""),message=clean(req.body?.message,5000);if(!uuidPattern.test(id)||message.length<2)return res.status(400).json({error:"Write an update before sending it."});
    try{const item=await pool.query("SELECT id,destination,assigned_to,status FROM front_desk_cases WHERE id=$1",[id]);if(!item.rowCount)return res.status(404).json({error:"This enquiry was not found."});const record=item.rows[0];if(!await canAccessCase(req.user,record))return res.status(403).json({error:"This enquiry is not routed to your office or assigned to you."});
      const frontdesk=["front_desk","owner","admin"].includes(String(req.user.role||"").toLowerCase())||(await officeDestinations(req.user)).includes("Front Desk");const fromOffice=["owner","admin"].includes(String(req.user.role||"").toLowerCase())?"Main Admin":frontdesk?"Front Desk":clean(req.user.role_title||req.user.role,100);const toOffice=frontdesk?record.destination:"Front Desk";
      await pool.query("INSERT INTO front_desk_case_updates(case_id,from_user,from_office,to_office,message) VALUES($1,$2,$3,$4,$5)",[id,req.user.id,fromOffice,toOffice,message]);const nextStatus=frontdesk?"Routed":"Waiting for family";await pool.query("UPDATE front_desk_cases SET status=$2,updated_by=$3,updated_at=NOW() WHERE id=$1",[id,nextStatus,req.user.id]);await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'front-desk-office-update',$2)",[req.user.id,`${id} · ${fromOffice} → ${toOffice}`]);setHeader(res);res.status(201).json({ok:true,status:nextStatus});
    }catch(error){next(error)}
  });

  app.post("/api/front-desk/office-updates",deskAccess,async(req,res,next)=>{
    const topic=clean(req.body?.topic,180),details=clean(req.body?.details,5000),category=clean(req.body?.category,60)||"General",destination=clean(req.body?.destination,100),priority=clean(req.body?.priority,16)||"Normal";
    if(topic.length<3||details.length<2||!CATEGORIES.includes(category)||!DESTINATIONS.includes(destination)||!PRIORITIES.includes(priority))return res.status(400).json({error:"Choose a valid office, area and priority, then add a subject and update."});
    const client=await pool.connect();try{await client.query("BEGIN");const result=await client.query(`INSERT INTO front_desk_cases(source,full_name,email,topic,details,category,destination,priority,status,created_by,updated_by) VALUES('staff',$1,$2,$3,$4,$5,$6,$7,'Routed',$8,$8) RETURNING id`,[clean(req.user.display_name||"Front Desk",180),clean(req.user.email,254),topic,details,category,destination,priority,req.user.id]);const id=result.rows[0].id;await client.query("INSERT INTO front_desk_case_updates(case_id,from_user,from_office,to_office,message) VALUES($1,$2,'Front Desk',$3,$4)",[id,req.user.id,destination,details]);await client.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'front-desk-office-update-created',$2)",[req.user.id,`${id} · Front Desk → ${destination}`]);await client.query("COMMIT");setHeader(res);res.status(201).json({ok:true,id,message:`Update routed to ${destination}. It is now available in the internal office communications panel.`});}catch(error){await client.query("ROLLBACK").catch(()=>{});next(error);}finally{client.release();}
  });

  app.post("/api/staff/front-desk-message",requireRole("principal","teacher","admissions","finance","content","front_desk","driver","staff"),async(req,res,next)=>{
    const topic=clean(req.body?.topic,180),details=clean(req.body?.details,5000),category=clean(req.body?.category,60)||"General";
    if(topic.length<3||details.length<2)return res.status(400).json({error:"Add a short subject and the information Front Desk needs to follow up."});
    try{const result=await pool.query(`INSERT INTO front_desk_cases(source,full_name,email,topic,details,category,destination,priority,status,assigned_to,created_by,updated_by)
      VALUES('staff',$1,$2,$3,$4,$5,'Front Desk',$6,'New',$7,$7,$7) RETURNING id`,[clean(req.user.display_name||"Staff member",180),clean(req.user.email,254),topic,details,[...CATEGORIES,"Staff update"].includes(category)?category:"General",["Low","Normal","High","Urgent"].includes(req.body?.priority)?req.body.priority:"Normal",req.user.id]);
      await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'staff-front-desk-update',$2)",[req.user.id,result.rows[0].id]);setHeader(res);res.status(201).json({ok:true,id:result.rows[0].id,message:"Your update has been sent to Front Desk for routing and follow-up."});
    }catch(error){next(error);}
  });

  app.get("/api/front-desk/dashboard", deskAccess, async (req, res, next) => {
    try {
      await pool.query(`INSERT INTO front_desk_cases(id,source,website_enquiry_id,full_name,email,topic,details,category,destination,priority,status,created_at,updated_at)
        SELECT e.id,'website',e.id,e.full_name,e.email,e.course,e.message,'General','General Office','Normal',
          CASE WHEN LOWER(COALESCE(e.status,'')) IN ('resolved','closed') THEN INITCAP(LOWER(e.status)) ELSE 'New' END,e.created_at,e.created_at
        FROM website_enquiries e ON CONFLICT(website_enquiry_id) DO UPDATE SET full_name=EXCLUDED.full_name,email=EXCLUDED.email,topic=EXCLUDED.topic,details=EXCLUDED.details`);
      const [cases, visits, staff, messages] = await Promise.all([
        pool.query(`SELECT c.id,c.source,c.full_name,c.email,c.phone,c.topic,c.details,c.category,c.destination,c.priority,c.status,c.follow_up_at,c.internal_notes,c.created_at,c.updated_at,
          assigned.id AS assigned_id,assigned.display_name AS assigned_name,created.display_name AS logged_by,
          (SELECT json_agg(json_build_object('id',m.id,'to',m.to_email,'subject',m.subject,'status',m.status,'sentAt',m.sent_at,'createdAt',m.created_at) ORDER BY m.created_at DESC)
            FROM front_desk_email_log m WHERE m.case_id=c.id) AS email_history,
          (SELECT json_agg(json_build_object('id',u.id,'fromOffice',u.from_office,'toOffice',u.to_office,'message',u.message,'createdAt',u.created_at,'author',author.display_name) ORDER BY u.created_at)
            FROM front_desk_case_updates u LEFT JOIN app_users author ON author.id=u.from_user WHERE u.case_id=c.id) AS updates
          FROM front_desk_cases c LEFT JOIN app_users assigned ON assigned.id=c.assigned_to LEFT JOIN app_users created ON created.id=c.created_by
          ORDER BY CASE c.priority WHEN 'Urgent' THEN 0 WHEN 'High' THEN 1 ELSE 2 END,c.created_at DESC LIMIT 250`),
        pool.query(`SELECT v.id,v.full_name,v.organization,v.phone,v.email,v.purpose,v.destination,v.appointment_at,v.status,v.checked_in_at,v.checked_out_at,v.notes,v.created_at,
          u.display_name AS staff_name,logger.display_name AS logged_by FROM front_desk_visits v
          LEFT JOIN app_users u ON u.id=v.staff_to_see LEFT JOIN app_users logger ON logger.id=v.logged_by
          ORDER BY COALESCE(v.appointment_at,v.created_at) DESC LIMIT 150`),
        pool.query(`SELECT id,email,display_name,role_title,role FROM app_users WHERE active=TRUE AND role NOT IN ('owner','admin','parent','student') ORDER BY display_name,email`),
        pool.query(`SELECT m.id,m.case_id,m.to_email,m.subject,m.status,m.provider_message_id,m.error_message,m.sent_at,m.created_at,c.full_name AS recipient_name,c.topic
          FROM front_desk_email_log m JOIN front_desk_cases c ON c.id=m.case_id ORDER BY m.created_at DESC LIMIT 100`)
      ]);
      const sender=mailer.frontDeskEmailStatus();
      const contactResult=await pool.query("SELECT state_key,value FROM site_state WHERE state_key=ANY($1::text[])",[ ["dipvtc_site_email","dipvtc_site_phones","dipvtc_site_address","dipvtc_site_whatsapp"] ]);
      const contacts=Object.fromEntries(contactResult.rows.map(row=>[row.state_key.replace("dipvtc_site_", ""),row.value]));
      const dateInSchoolZone=value=>{const parts=new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Johannesburg",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date(value));const part=type=>parts.find(item=>item.type===type)?.value||"";return `${part("year")}-${part("month")}-${part("day")}`};
      const today=dateInSchoolZone(new Date());
      const openCount=cases.rows.filter(row=>!['Resolved','Closed'].includes(row.status)).length;
      const urgentCount=cases.rows.filter(row=>['High','Urgent'].includes(row.priority)&&!['Resolved','Closed'].includes(row.status)).length;
      const visitsToday=visits.rows.filter(row=>row.checked_in_at&&dateInSchoolZone(row.checked_in_at)===today).length;
      const upcoming=visits.rows.filter(row=>row.status==='Scheduled'&&row.appointment_at&&new Date(row.appointment_at)>=new Date()).length;
      setHeader(res);res.json({cases:cases.rows,visits:visits.rows,staff:staff.rows,emailLog:messages.rows,sender,categories:CATEGORIES,destinations:DESTINATIONS,priorities:PRIORITIES,statuses:CASE_STATUSES,visitStatuses:VISIT_STATUSES,stats:{open:openCount,urgent:urgentCount,visitsToday,upcoming},contacts});
    } catch(error) { next(error); }
  });

  app.post("/api/front-desk/cases", deskAccess, async (req, res, next) => {
    const source=clean(req.body?.source,24),name=clean(req.body?.name,180),email=clean(req.body?.email,254),phone=clean(req.body?.phone,48),topic=clean(req.body?.topic,180),details=clean(req.body?.details,8000),category=clean(req.body?.category,60),destination=clean(req.body?.destination,100),priority=clean(req.body?.priority,16);
    if(!['walk-in','phone','email','whatsapp'].includes(source)||!name||!topic||!details||!CATEGORIES.includes(category)||!DESTINATIONS.includes(destination)||!PRIORITIES.includes(priority)||(email&&!emailOk(email))||(source==='email'&&!emailOk(email)))return res.status(400).json({error:'Enter the contact, enquiry details, and valid routing choices.'});
    try{const result=await pool.query(`INSERT INTO front_desk_cases(source,full_name,email,phone,topic,details,category,destination,priority,status,created_by,updated_by)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'New',$10,$10) RETURNING id`,[source,name,email,phone,topic,details,category,destination,priority,req.user.id]);
      await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'front-desk-enquiry-logged',$2)",[req.user.id,`${source}: ${name} · ${topic}`.slice(0,120)]);setHeader(res);res.status(201).json({ok:true,id:result.rows[0].id});
    }catch(error){next(error)}
  });

  app.patch("/api/front-desk/cases/:id", deskAccess, async (req,res,next)=>{
    const id=String(req.params.id||'');if(!uuidPattern.test(id))return res.status(400).json({error:'Choose a valid enquiry record.'});
    const category=clean(req.body?.category,60),destination=clean(req.body?.destination,100),priority=clean(req.body?.priority,16),status=clean(req.body?.status,32),notes=clean(req.body?.internalNotes,5000),assignedId=clean(req.body?.assignedId,48),followUp=clean(req.body?.followUpAt,40);
    if(!CATEGORIES.includes(category)||!DESTINATIONS.includes(destination)||!PRIORITIES.includes(priority)||!CASE_STATUSES.includes(status)||(assignedId&&!uuidPattern.test(assignedId))||(followUp&&Number.isNaN(Date.parse(followUp))))return res.status(400).json({error:'Check the category, destination, priority, status, assignment and follow-up date.'});
    try{if(assignedId){const assignee=await pool.query("SELECT id FROM app_users WHERE id=$1 AND active=TRUE AND role NOT IN ('owner','admin','parent','student')",[assignedId]);if(!assignee.rowCount)return res.status(400).json({error:"Choose an active staff contact."});}const result=await pool.query(`UPDATE front_desk_cases SET category=$2,destination=$3,priority=$4,status=$5,internal_notes=$6,
      assigned_to=$7,follow_up_at=$8,updated_by=$9,updated_at=NOW() WHERE id=$1 RETURNING id`,[id,category,destination,priority,status,notes,assignedId||null,followUp||null,req.user.id]);
      if(!result.rowCount)return res.status(404).json({error:'This enquiry was not found.'});
      await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'front-desk-enquiry-updated',$2)",[req.user.id,`${id} · ${status}`]);setHeader(res);res.json({ok:true});
    }catch(error){next(error)}
  });

  app.post("/api/front-desk/cases/:id/reply", deskAccess, async (req,res,next)=>{
    const id=String(req.params.id||''),subject=clean(req.body?.subject,180),body=clean(req.body?.body,10000);if(!uuidPattern.test(id)||!subject||body.length<2)return res.status(400).json({error:'Write a subject and a reply before sending.'});
    try{const item=await pool.query("SELECT id,email,full_name,topic FROM front_desk_cases WHERE id=$1",[id]);if(!item.rowCount)return res.status(404).json({error:'This enquiry was not found.'});if(!emailOk(item.rows[0].email))return res.status(400).json({error:'This enquiry has no valid email address. Use the recorded phone or visitor details to follow up.'});
      const queued=await pool.query("INSERT INTO front_desk_email_log(case_id,to_email,subject,body,status,sent_by) VALUES($1,$2,$3,$4,'queued',$5) RETURNING id",[id,item.rows[0].email,subject,body,req.user.id]);
      try{const result=await mailer.sendFrontDeskEmail({to:item.rows[0].email,subject,text:body});await pool.query("UPDATE front_desk_email_log SET status='sent',provider_message_id=$2,sent_at=NOW() WHERE id=$1",[queued.rows[0].id,result.messageId]);await pool.query("UPDATE front_desk_cases SET status='Waiting for family',updated_by=$2,updated_at=NOW() WHERE id=$1",[id,req.user.id]);await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'front-desk-email-sent',$2)",[req.user.id,`${item.rows[0].email} · ${subject}`.slice(0,120)]);setHeader(res);res.json({ok:true,from:result.fromAddress,to:item.rows[0].email});}
      catch(mailError){await pool.query("UPDATE front_desk_email_log SET status='failed',error_message=$2 WHERE id=$1",[queued.rows[0].id,clean(mailError.message,500)]);return res.status(mailError.status||503).json({error:mailError.message||'The email service could not send this reply. The failed attempt was recorded.'});}
    }catch(error){next(error)}
  });

  app.post("/api/front-desk/visits", deskAccess, async(req,res,next)=>{
    const name=clean(req.body?.name,180),organization=clean(req.body?.organization,180),phone=clean(req.body?.phone,48),email=clean(req.body?.email,254),purpose=clean(req.body?.purpose,2000),destination=clean(req.body?.destination,100),staffId=clean(req.body?.staffId,48),appointmentAt=clean(req.body?.appointmentAt,40),notes=clean(req.body?.notes,2000),type=clean(req.body?.type,20);
    if(!name||!purpose||!DESTINATIONS.includes(destination)||(email&&!emailOk(email))||(staffId&&!uuidPattern.test(staffId))||(appointmentAt&&Number.isNaN(Date.parse(appointmentAt)))||!['walk-in','appointment'].includes(type)||(type==='appointment'&&!appointmentAt))return res.status(400).json({error:'Enter the visitor, purpose, destination, and valid appointment details.'});
    const status=type==='appointment'?'Scheduled':'Arrived',checkedIn=status==='Arrived'?new Date():null;
    try{if(staffId){const assignee=await pool.query("SELECT id FROM app_users WHERE id=$1 AND active=TRUE AND role NOT IN ('owner','admin','parent','student')",[staffId]);if(!assignee.rowCount)return res.status(400).json({error:"Choose an active staff member."});}const result=await pool.query(`INSERT INTO front_desk_visits(full_name,organization,phone,email,purpose,destination,staff_to_see,appointment_at,status,checked_in_at,notes,logged_by)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,[name,organization,phone,email,purpose,destination,staffId||null,appointmentAt||null,status,checkedIn,notes,req.user.id]);await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'front-desk-visitor-logged',$2)",[req.user.id,`${name} · ${purpose}`.slice(0,120)]);setHeader(res);res.status(201).json({ok:true,id:result.rows[0].id});}catch(error){next(error)}
  });

  app.patch("/api/front-desk/visits/:id", deskAccess, async(req,res,next)=>{
    const id=String(req.params.id||''),status=clean(req.body?.status,16);if(!uuidPattern.test(id)||!VISIT_STATUSES.includes(status))return res.status(400).json({error:'Choose a valid visitor status.'});
    try{const result=await pool.query(`UPDATE front_desk_visits SET status=$2,checked_in_at=CASE WHEN $2='Arrived' THEN COALESCE(checked_in_at,NOW()) ELSE checked_in_at END,checked_out_at=CASE WHEN $2='Completed' THEN COALESCE(checked_out_at,NOW()) ELSE checked_out_at END,updated_at=NOW() WHERE id=$1 RETURNING id`,[id,status]);if(!result.rowCount)return res.status(404).json({error:'This visit was not found.'});await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'front-desk-visitor-status-updated',$2)",[req.user.id,`${id} · ${status}`]);setHeader(res);res.json({ok:true});}catch(error){next(error)}
  });
}

module.exports = { ensureFrontDeskTables, installFrontDeskRoutes };
