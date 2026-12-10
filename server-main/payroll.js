const BASE_ROLE_TITLES = [
  ["principal", "Principal"],
  ["teacher", "Teacher / Tutor / Lecturer"],
  ["admin", "Admin"],
  ["admissions", "Admissions Officer"],
  ["finance", "Finance / Fees Officer"],
  ["content", "Content Manager"],
  ["front_desk", "Front Desk"],
  ["driver", "Driver"],
  ["staff", "Staff"]
];
const TITLE_CODES = new Map(BASE_ROLE_TITLES.flatMap(([code, title]) => [[title.toLowerCase(), code], [code.toLowerCase(), code]]));
const OFFICE_ROLES = ["owner", "admin", "finance"];

function monthDate(period) {
  const value = String(period || "");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) throw Object.assign(new Error("Choose a valid payroll month."), { status: 400 });
  return `${value}-01`;
}
function localMonth() {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Johannesburg", year: "numeric", month: "2-digit" }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}`;
}
function decodeJson(value, fallback) {
  let parsed = value;
  for (let i = 0; typeof parsed === "string" && i < 3; i++) { try { parsed = JSON.parse(parsed); } catch { return fallback; } }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : fallback;
}
function decodeTasks(value) { let parsed = value; for (let i = 0; typeof parsed === "string" && i < 3; i++) { try { parsed = JSON.parse(parsed); } catch { return []; } } return Array.isArray(parsed) ? parsed : []; }
function taskScore(tasks, email, period, attendanceTask = null) {
  const assigned = tasks.filter(task => String(task.to || "").trim().toLowerCase() === String(email || "").trim().toLowerCase() && String(task.deadline || task.assignedAt || "").slice(0, 7) === period);
  const completed = assigned.filter(task => String(task.status).toLowerCase() === "completed").length;
  if (attendanceTask?.assigned) {
    assigned.push({ title: "Student Daily Attendance", status: attendanceTask.completed ? "completed" : "in_progress", systemTask: true });
    if (attendanceTask.completed) return { score: Math.round((completed + 1) / assigned.length * 100), assigned: assigned.length, completed: completed + 1, attendanceTask };
  }
  const totalCompleted = completed;
  return { score: assigned.length ? Math.round(totalCompleted / assigned.length * 100) : 100, assigned: assigned.length, completed: totalCompleted, attendanceTask };
}
function roleCode(title) {
  const text = String(title || "").trim(), normalized = text.toLowerCase();
  if (TITLE_CODES.has(normalized)) return TITLE_CODES.get(normalized);
  const slug = normalized.normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32);
  return slug || "staff";
}
function roleCatalog(rawProfiles) {
  const profiles = decodeJson(rawProfiles, {}), entries = new Map(BASE_ROLE_TITLES);
  for (const title of Object.keys(profiles)) {
    const label = String(title || "").trim();
    if (!label || ["owner", "parent", "student"].includes(label.toLowerCase())) continue;
    entries.set(roleCode(label), label);
  }

  return [...entries].map(([code, label]) => ({ code, label }));
}
function staffRoleCode(member) { return roleCode(member.role === "admin" ? "Admin" : member.role_title || member.role || "Staff"); }
function money(value) { return Math.round((Number(value) + Number.EPSILON) * 100) / 100; }
async function ensurePayrollTables(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS staff_salary_role_rates (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(), role_code VARCHAR(32) NOT NULL,
    monthly_amount NUMERIC(12,2) NOT NULL CHECK (monthly_amount >= 0),
    effective_from_month DATE NOT NULL, created_by UUID REFERENCES app_users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(role_code, effective_from_month),
    CHECK (EXTRACT(DAY FROM effective_from_month) = 1)
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS staff_salary_payments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(), staff_user_id UUID NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
    period_month DATE NOT NULL CHECK (EXTRACT(DAY FROM period_month) = 1), role_code VARCHAR(32) NOT NULL,
    monthly_salary NUMERIC(12,2) NOT NULL CHECK (monthly_salary >= 0), task_score SMALLINT NOT NULL CHECK (task_score BETWEEN 0 AND 100),
    earned_amount NUMERIC(12,2) NOT NULL CHECK (earned_amount >= 0), amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
    payment_method VARCHAR(80) NOT NULL DEFAULT 'Bank transfer', reference_note VARCHAR(500) NOT NULL DEFAULT '',
    recorded_by UUID REFERENCES app_users(id) ON DELETE SET NULL, recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    acknowledged_by UUID REFERENCES app_users(id) ON DELETE SET NULL, acknowledged_at TIMESTAMPTZ,
    acknowledgement_note VARCHAR(500) NOT NULL DEFAULT ''
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS staff_salary_calculation_modes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(), staff_user_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
    calculation_mode VARCHAR(16) NOT NULL CHECK (calculation_mode IN ('manual','calculator')),
    effective_from_month DATE NOT NULL CHECK (EXTRACT(DAY FROM effective_from_month)=1),
    changed_by UUID REFERENCES app_users(id) ON DELETE SET NULL, changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(staff_user_id,effective_from_month)
  )`);
  await pool.query("ALTER TABLE staff_salary_payments ADD COLUMN IF NOT EXISTS calculation_mode VARCHAR(16) NOT NULL DEFAULT 'manual'");
  await pool.query("CREATE INDEX IF NOT EXISTS staff_salary_modes_staff_month_idx ON staff_salary_calculation_modes(staff_user_id,effective_from_month DESC)");  await pool.query("CREATE INDEX IF NOT EXISTS staff_salary_payments_staff_period_idx ON staff_salary_payments(staff_user_id,period_month,recorded_at DESC)");
  await pool.query("CREATE INDEX IF NOT EXISTS staff_salary_rates_role_period_idx ON staff_salary_role_rates(role_code,effective_from_month DESC)");
}
function installPayrollRoutes(app, { pool, requireRole }) {
  async function tasksFor(client) { const result = await client.query("SELECT value FROM site_state WHERE state_key='dipvtc_tasks'"); return decodeTasks(result.rows[0]?.value); }
  async function profilesFor(client) { const result = await client.query("SELECT value FROM site_state WHERE state_key='dipvtc_roles_v2'"); return result.rows[0]?.value ?? {}; }
  async function rateFor(client, code, period) {
    const result = await client.query("SELECT monthly_amount,effective_from_month FROM staff_salary_role_rates WHERE role_code=$1 AND effective_from_month<=$2::date ORDER BY effective_from_month DESC LIMIT 1", [code, monthDate(period)]);
    return result.rows[0] ? Number(result.rows[0].monthly_amount) : null;
  }
  async function attendanceTaskFor(client, member, period) {
    if (member.role !== "teacher") return null;
    const [year, month] = period.split("-").map(Number), monthStart = `${period}-01`;
    const nextMonthStart = new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
    const monthEnd = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    const nowParts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Johannesburg", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).map(part => [part.type, part.value]));
    const today = `${nowParts.year}-${nowParts.month}-${nowParts.day}`;
    const closed = today > nextMonthStart || (today === nextMonthStart && (Number(nowParts.hour) > 0 || Number(nowParts.minute) >= 1));
    const classes = (await client.query(
      "SELECT DISTINCT c.id,c.name,c.level FROM classes c LEFT JOIN teacher_class_assignments a ON a.class_id=c.id AND a.teacher_id=$1 WHERE a.id IS NOT NULL OR (NULLIF(BTRIM($2),'') IS NOT NULL AND BTRIM($2) !~* '^(all sections?|whole school)$' AND LOWER(c.name)=LOWER(BTRIM($2))) ORDER BY c.name",
      [member.id, String(member.section || "")]
    )).rows;
    if (!classes.length) return { assigned: false, completed: false, daysRecorded: 0, requiredDays: 0 };
    const classNames = classes.map(row => row.name), weekdays = [];
    for (let date = new Date(`${monthStart}T00:00:00Z`); date <= new Date(`${monthEnd}T00:00:00Z`); date.setUTCDate(date.getUTCDate() + 1)) {
      const day = date.getUTCDay(); if (day !== 0 && day !== 6) weekdays.push(date.toISOString().slice(0, 10));
    }
    const elapsedDays = weekdays.filter(date => date <= today), cutoffAt = `${nextMonthStart}T00:01:00+02:00`;
    const records = (await client.query(
      "SELECT DISTINCT attendance_date::text AS attendance_date,class_name FROM exam_mark_attendance_audit WHERE recorded_by=$1 AND attendance_date BETWEEN $2::date AND $3::date AND attendance_date<=$4::date AND class_name=ANY($5::text[]) AND recorded_at<=$6::timestamptz",
      [member.id, monthStart, monthEnd, today, classNames, cutoffAt]
    )).rows;
    const saved = new Set(records.map(row => `${String(row.class_name).toLowerCase()}|${String(row.attendance_date).slice(0, 10)}`));
    const daysRecorded = classNames.reduce((sum, name) => sum + elapsedDays.filter(date => saved.has(`${String(name).toLowerCase()}|${date}`)).length, 0);
    const requiredDays = weekdays.length * classNames.length;
    return { assigned: true, completed: closed && requiredDays > 0 && daysRecorded === requiredDays, daysRecorded, elapsedDays: elapsedDays.length * classNames.length, requiredDays, classesCount: classNames.length, closed };
  }
  async function calculate(client, member, period, tasks) {
    const monthlySalary = await rateFor(client, staffRoleCode(member), period), attendanceTask = await attendanceTaskFor(client, member, period), progress = taskScore(tasks, member.email, period, attendanceTask);
    const modeResult = await client.query("SELECT calculation_mode FROM staff_salary_calculation_modes WHERE staff_user_id=$1 AND effective_from_month<=$2::date ORDER BY effective_from_month DESC LIMIT 1", [member.id, monthDate(period)]);
    const calculationMode = modeResult.rows[0]?.calculation_mode === "calculator" ? "calculator" : "manual";
    const calculatorAmount = monthlySalary === null ? null : money(monthlySalary * progress.score / 100);
    const earnedAmount = monthlySalary === null ? null : calculationMode === "calculator" ? calculatorAmount : money(monthlySalary);
    return { monthlySalary, score: progress.score, assignedTasks: progress.assigned, completedTasks: progress.completed, attendanceTask: progress.attendanceTask, calculatorAmount, calculationMode, earnedAmount };
  }
  app.get("/api/payroll/office", requireRole(...OFFICE_ROLES), async (req, res, next) => {
    try {
      const period = String(req.query.period || localMonth()); monthDate(period);
      const [staffResult, rateResult, paymentsResult, tasks, roleState] = await Promise.all([
        pool.query("SELECT id,email,display_name,role,role_title,section,active,staff_status FROM app_users WHERE active=TRUE AND role NOT IN ('owner','parent','student') ORDER BY display_name,email"),
        pool.query("SELECT id,role_code,monthly_amount,effective_from_month,created_at FROM staff_salary_role_rates ORDER BY effective_from_month DESC,role_code"),
        pool.query("SELECT p.id,p.staff_user_id,u.display_name,u.email,u.role_title,p.period_month,p.role_code,p.calculation_mode,p.monthly_salary,p.task_score,p.earned_amount,p.amount,p.payment_method,p.reference_note,p.recorded_at,p.acknowledged_at,p.acknowledgement_note,rec.display_name AS recorded_by_name,ack.display_name AS acknowledged_by_name FROM staff_salary_payments p JOIN app_users u ON u.id=p.staff_user_id LEFT JOIN app_users rec ON rec.id=p.recorded_by LEFT JOIN app_users ack ON ack.id=p.acknowledged_by WHERE p.period_month=$1::date ORDER BY u.display_name,p.recorded_at DESC", [monthDate(period)]),
        tasksFor(pool), profilesFor(pool)
      ]);
      const paid = new Map();
      for (const payment of paymentsResult.rows) paid.set(String(payment.staff_user_id), money((paid.get(String(payment.staff_user_id)) || 0) + Number(payment.amount)));
      const staff = await Promise.all(staffResult.rows.map(async member => {
        const calculation = await calculate(pool, member, period, tasks), amountPaid = paid.get(String(member.id)) || 0;
        return { ...member, roleCode: staffRoleCode(member), roleLabel: member.role === "admin" ? "Admin" : member.role_title || member.role, ...calculation, amountPaid, balance: calculation.earnedAmount === null ? null : money(Math.max(0, calculation.earnedAmount - amountPaid)) };
      }));
      const roles = roleCatalog(roleState);
      res.setHeader("Cache-Control", "private, no-store"); res.json({ period, roles, rates: rateResult.rows, staff, payments: paymentsResult.rows });
    } catch (error) { next(error); }
  });
  app.put("/api/payroll/role-rates", requireRole("owner", "admin"), async (req, res, next) => {
    let effectiveMonth;
    try { effectiveMonth = String(req.body?.effectiveFromMonth || localMonth()); monthDate(effectiveMonth); }
    catch (error) { return res.status(error.status || 400).json({ error: error.message }); }
    const amount = Number(req.body?.monthlyAmount), code = String(req.body?.roleCode || "");
    if (!Number.isFinite(amount) || amount < 0 || amount > 1000000) return res.status(400).json({ error: "Enter a monthly salary from R0 to R1,000,000." });
    if (effectiveMonth < localMonth()) return res.status(400).json({ error: "Salary rates can take effect this month or a future month. Earlier payroll periods stay unchanged." });
    try {
      const profiles = await profilesFor(pool), catalog = roleCatalog(profiles);
      if (!catalog.some(role => role.code === code)) return res.status(400).json({ error: "Choose a role currently listed in Owner staff roles." });
      const result = await pool.query("INSERT INTO staff_salary_role_rates(role_code,monthly_amount,effective_from_month,created_by) VALUES($1,$2,$3::date,$4) ON CONFLICT(role_code,effective_from_month) DO UPDATE SET monthly_amount=EXCLUDED.monthly_amount,created_by=EXCLUDED.created_by,created_at=NOW() RETURNING id,role_code,monthly_amount,effective_from_month,created_at", [code, money(amount), monthDate(effectiveMonth), req.user.id]);
      await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'staff-salary-role-rate-set',$2)", [req.user.id, `${code} · ${effectiveMonth} · R${money(amount).toFixed(2)}`.slice(0, 200)]);
      res.setHeader("Cache-Control", "no-store"); res.json({ rate: result.rows[0] });
    } catch (error) { next(error); }
  });
  app.put("/api/payroll/calculation-mode", requireRole("owner", "admin"), async (req, res, next) => {
    const staffId = String(req.body?.staffUserId || ""), mode = String(req.body?.calculationMode || ""), effectiveMonth = String(req.body?.effectiveFromMonth || localMonth());
    try { monthDate(effectiveMonth); } catch (error) { return res.status(error.status || 400).json({ error: error.message }); }
    if (!/^[0-9a-f-]{36}$/i.test(staffId)) return res.status(400).json({ error: "Choose an active staff member." });
    if (!["manual", "calculator"].includes(mode)) return res.status(400).json({ error: "Choose Manual salary or Task calculator." });
    if (effectiveMonth < localMonth()) return res.status(400).json({ error: "Calculation mode can take effect this month or a future month." });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const member = await client.query("SELECT id FROM app_users WHERE id=$1 AND active=TRUE AND role NOT IN ('owner','parent','student') FOR UPDATE", [staffId]);
      if (!member.rowCount) throw Object.assign(new Error("The selected active staff account could not be found."), { status: 404 });
      const payments = await client.query("SELECT 1 FROM staff_salary_payments WHERE staff_user_id=$1 AND period_month=$2::date LIMIT 1", [staffId, monthDate(effectiveMonth)]);
      if (payments.rowCount) throw Object.assign(new Error("This month already has salary payments. Apply the calculation change from a future month to preserve the saved payroll."), { status: 409 });
      await client.query("INSERT INTO staff_salary_calculation_modes(staff_user_id,calculation_mode,effective_from_month,changed_by) VALUES($1,$2,$3::date,$4) ON CONFLICT(staff_user_id,effective_from_month) DO UPDATE SET calculation_mode=EXCLUDED.calculation_mode,changed_by=EXCLUDED.changed_by,changed_at=NOW()", [staffId, mode, monthDate(effectiveMonth), req.user.id]);
      await client.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'staff-salary-calculation-mode-set',$2)", [req.user.id, `${staffId} · ${effectiveMonth} · ${mode}`.slice(0, 200)]);
      await client.query("COMMIT"); res.setHeader("Cache-Control", "no-store"); res.json({ ok: true, staffUserId: staffId, calculationMode: mode, effectiveFromMonth: effectiveMonth });
    } catch (error) { await client.query("ROLLBACK").catch(() => {}); next(error); } finally { client.release(); }
  });  app.post("/api/payroll/payments", requireRole(...OFFICE_ROLES), async (req, res, next) => {
    const staffId = String(req.body?.staffUserId || ""), amount = Number(req.body?.amount), method = String(req.body?.paymentMethod || "Bank transfer").trim().slice(0, 80) || "Bank transfer", note = String(req.body?.referenceNote || "").trim().slice(0, 500);
    let period;
    try { period = String(req.body?.period || ""); monthDate(period); } catch (error) { return res.status(error.status || 400).json({ error: error.message }); }
    if (!/^[0-9a-f-]{36}$/i.test(staffId)) return res.status(400).json({ error: "Choose an active staff member." });
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000) return res.status(400).json({ error: "Enter a payment amount greater than R0 and no more than R1,000,000." });
    const client = await pool.connect();
    try {
      await client.query("BEGIN"); await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`staff-payroll:${staffId}:${period}`]);
      const memberResult = await client.query("SELECT id,email,role,role_title FROM app_users WHERE id=$1 AND active=TRUE AND role NOT IN ('owner','parent','student') FOR UPDATE", [staffId]);
      if (!memberResult.rowCount) throw Object.assign(new Error("The selected active staff account could not be found."), { status: 404 });
      const member = memberResult.rows[0], tasks = await tasksFor(client), calculation = await calculate(client, member, period, tasks);
      if (calculation.monthlySalary === null) throw Object.assign(new Error(`Set the ${member.role_title || member.role} monthly salary before recording a payment.`), { status: 409 });
      const prior = await client.query("SELECT COALESCE(SUM(amount),0)::numeric AS paid FROM staff_salary_payments WHERE staff_user_id=$1 AND period_month=$2::date", [staffId, monthDate(period)]);
      const balance = money(Math.max(0, Number(calculation.earnedAmount) - Number(prior.rows[0]?.paid || 0)));
      if (amount > balance) throw Object.assign(new Error(`This payment exceeds the current payable balance of R${balance.toFixed(2)}.`), { status: 409 });
      const inserted = await client.query("INSERT INTO staff_salary_payments(staff_user_id,period_month,role_code,calculation_mode,monthly_salary,task_score,earned_amount,amount,payment_method,reference_note,recorded_by) VALUES($1,$2::date,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *", [staffId, monthDate(period), staffRoleCode(member), calculation.calculationMode, calculation.monthlySalary, calculation.score, calculation.earnedAmount, money(amount), method, note, req.user.id]);
      await client.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'staff-salary-payment-recorded',$2)", [req.user.id, `${staffId} · ${period} · R${money(amount).toFixed(2)}`.slice(0, 200)]);
      await client.query("COMMIT"); res.status(201).json({ payment: inserted.rows[0] });
    } catch (error) { await client.query("ROLLBACK").catch(() => {}); next(error); } finally { client.release(); }
  });
  const selfRoles = [...new Set([...BASE_ROLE_TITLES.map(([code]) => code), "admin"])];
  app.get("/api/payroll/me", requireRole(...selfRoles), async (req, res, next) => {
    try {
      const period = String(req.query.period || localMonth()); monthDate(period);
      const [tasks, memberResult, payments] = await Promise.all([
        tasksFor(pool), pool.query("SELECT id,email,role,role_title FROM app_users WHERE id=$1 AND role NOT IN ('owner','parent','student')", [req.user.id]),
        pool.query("SELECT p.id,p.period_month,p.calculation_mode,p.monthly_salary,p.task_score,p.earned_amount,p.amount,p.payment_method,p.reference_note,p.recorded_at,p.acknowledged_at,p.acknowledgement_note,rec.display_name AS recorded_by_name FROM staff_salary_payments p LEFT JOIN app_users rec ON rec.id=p.recorded_by WHERE p.staff_user_id=$1 ORDER BY p.period_month DESC,p.recorded_at DESC", [req.user.id])
      ]);
      if (!memberResult.rowCount) return res.status(404).json({ error: "No staff payroll account is linked to this sign-in." });
      const member = memberResult.rows[0], calculation = await calculate(pool, member, period, tasks), periodPayments = payments.rows.filter(payment => String(payment.period_month).slice(0, 7) === period), amountPaid = money(periodPayments.reduce((sum, payment) => sum + Number(payment.amount), 0));
      res.setHeader("Cache-Control", "private, no-store"); res.json({ period, roleLabel: member.role === "admin" ? "Admin" : member.role_title || member.role, ...calculation, amountPaid, balance: calculation.earnedAmount === null ? null : money(Math.max(0, calculation.earnedAmount - amountPaid)), payments: payments.rows });
    } catch (error) { next(error); }
  });
  app.post("/api/payroll/payments/:id/acknowledge", requireRole(...selfRoles), async (req, res, next) => {
    const note = String(req.body?.note || "").trim().slice(0, 500);
    try {
      const result = await pool.query("UPDATE staff_salary_payments SET acknowledged_by=$2,acknowledged_at=NOW(),acknowledgement_note=$3 WHERE id=$1 AND staff_user_id=$2 AND acknowledged_at IS NULL RETURNING id,period_month,amount,acknowledged_at", [req.params.id, req.user.id, note]);
      if (!result.rowCount) {
        const existing = await pool.query("SELECT 1 FROM staff_salary_payments WHERE id=$1 AND staff_user_id=$2 AND acknowledged_at IS NOT NULL", [req.params.id, req.user.id]);
        if (existing.rowCount) return res.status(409).json({ error: "You have already confirmed receipt of this payment." });
        return res.status(404).json({ error: "This salary payment is not assigned to your account." });
      }
      await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'staff-salary-payment-acknowledged',$2)", [req.user.id, `${result.rows[0].period_month} · R${Number(result.rows[0].amount).toFixed(2)}`.slice(0, 200)]);
      res.setHeader("Cache-Control", "no-store"); res.json({ payment: result.rows[0] });
    } catch (error) { next(error); }
  });
}
module.exports = { ensurePayrollTables, installPayrollRoutes };
