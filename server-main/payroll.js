const ROLE_LABELS = Object.freeze({
  teacher: "Teacher / Tutor / Lecturer",
  principal: "Principal",
  admin: "Admin",
  admissions: "Admissions Officer",
  finance: "Finance Office",
  content: "Content Manager",
  front_desk: "Front Desk",
  driver: "Driver",
  staff: "Staff"
});

const STAFF_ROLES = Object.keys(ROLE_LABELS);
const OFFICE_ROLES = ["owner", "admin", "finance"];

function monthDate(period) {
  const value = String(period || "");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) {
    throw Object.assign(new Error("Choose a valid payroll month."), { status: 400 });
  }
  return `${value}-01`;
}

function localMonth() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Johannesburg", year: "numeric", month: "2-digit"
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}`;
}

function decodeTasks(value) {
  let tasks = value;
  for (let i = 0; typeof tasks === "string" && i < 3; i++) {
    try { tasks = JSON.parse(tasks); } catch { return []; }
  }
  return Array.isArray(tasks) ? tasks : [];
}

function taskScore(tasks, email, period) {
  const assigned = tasks.filter(task => {
    if (String(task.to || "").trim().toLowerCase() !== String(email || "").trim().toLowerCase()) return false;
    const taskPeriod = String(task.deadline || task.assignedAt || "").slice(0, 7);
    return taskPeriod === period;
  });
  if (!assigned.length) return { score: 100, assigned: 0, completed: 0 };
  const completed = assigned.filter(task => String(task.status).toLowerCase() === "completed").length;
  return { score: Math.round(completed / assigned.length * 100), assigned: assigned.length, completed };
}

function money(value) { return Math.round((Number(value) + Number.EPSILON) * 100) / 100; }

async function ensurePayrollTables(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS staff_salary_role_rates (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    role_code VARCHAR(32) NOT NULL,
    monthly_amount NUMERIC(12,2) NOT NULL CHECK (monthly_amount >= 0),
    effective_from_month DATE NOT NULL,
    created_by UUID REFERENCES app_users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(role_code, effective_from_month),
    CHECK (EXTRACT(DAY FROM effective_from_month) = 1)
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS staff_salary_payments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    staff_user_id UUID NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
    period_month DATE NOT NULL CHECK (EXTRACT(DAY FROM period_month) = 1),
    role_code VARCHAR(32) NOT NULL,
    monthly_salary NUMERIC(12,2) NOT NULL CHECK (monthly_salary >= 0),
    task_score SMALLINT NOT NULL CHECK (task_score BETWEEN 0 AND 100),
    earned_amount NUMERIC(12,2) NOT NULL CHECK (earned_amount >= 0),
    amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
    payment_method VARCHAR(80) NOT NULL DEFAULT 'Bank transfer',
    reference_note VARCHAR(500) NOT NULL DEFAULT '',
    recorded_by UUID REFERENCES app_users(id) ON DELETE SET NULL,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    acknowledged_by UUID REFERENCES app_users(id) ON DELETE SET NULL,
    acknowledged_at TIMESTAMPTZ,
    acknowledgement_note VARCHAR(500) NOT NULL DEFAULT ''
  )`);
  await pool.query("CREATE INDEX IF NOT EXISTS staff_salary_payments_staff_period_idx ON staff_salary_payments(staff_user_id,period_month,recorded_at DESC)");
  await pool.query("CREATE INDEX IF NOT EXISTS staff_salary_rates_role_period_idx ON staff_salary_role_rates(role_code,effective_from_month DESC)");
}

function installPayrollRoutes(app, { pool, requireRole }) {
  async function tasksFor(client) {
    const result = await client.query("SELECT value FROM site_state WHERE state_key='dipvtc_tasks'");
    return decodeTasks(result.rows[0]?.value);
  }

  async function rateFor(client, roleCode, period) {
    const result = await client.query(
      "SELECT monthly_amount,effective_from_month FROM staff_salary_role_rates WHERE role_code=$1 AND effective_from_month<=$2::date ORDER BY effective_from_month DESC LIMIT 1",
      [roleCode, monthDate(period)]
    );
    return result.rows[0] ? Number(result.rows[0].monthly_amount) : null;
  }

  async function calculate(client, staff, period, tasks) {
    const base = await rateFor(client, staff.role, period);
    const progress = taskScore(tasks, staff.email, period);
    const earned = base === null ? null : money(base * progress.score / 100);
    return { monthlySalary: base, score: progress.score, assignedTasks: progress.assigned, completedTasks: progress.completed, earnedAmount: earned };
  }

  app.get("/api/payroll/office", requireRole(...OFFICE_ROLES), async (req, res, next) => {
    try {
      const period = String(req.query.period || localMonth());
      monthDate(period);
      const [staffResult, rateResult, paymentsResult, tasks] = await Promise.all([
        pool.query("SELECT id,email,display_name,role,role_title,section,active,staff_status FROM app_users WHERE role NOT IN ('owner','parent','student') ORDER BY active DESC,display_name,email"),
        pool.query("SELECT id,role_code,monthly_amount,effective_from_month,created_at FROM staff_salary_role_rates ORDER BY effective_from_month DESC,role_code"),
        pool.query("SELECT p.id,p.staff_user_id,u.display_name,u.email,u.role_title,p.period_month,p.role_code,p.monthly_salary,p.task_score,p.earned_amount,p.amount,p.payment_method,p.reference_note,p.recorded_at,p.acknowledged_at,p.acknowledgement_note,rec.display_name AS recorded_by_name,ack.display_name AS acknowledged_by_name FROM staff_salary_payments p JOIN app_users u ON u.id=p.staff_user_id LEFT JOIN app_users rec ON rec.id=p.recorded_by LEFT JOIN app_users ack ON ack.id=p.acknowledged_by WHERE p.period_month=$1::date ORDER BY u.display_name,p.recorded_at DESC", [monthDate(period)]),
        tasksFor(pool)
      ]);
      const paid = new Map();
      for (const payment of paymentsResult.rows) paid.set(String(payment.staff_user_id), money((paid.get(String(payment.staff_user_id)) || 0) + Number(payment.amount)));
      const staff = await Promise.all(staffResult.rows.map(async member => {
        const calculation = await calculate(pool, member, period, tasks);
        const amountPaid = paid.get(String(member.id)) || 0;
        return { ...member, roleLabel: ROLE_LABELS[member.role] || member.role_title || member.role, ...calculation, amountPaid, balance: calculation.earnedAmount === null ? null : money(Math.max(0, calculation.earnedAmount - amountPaid)) };
      }));
      res.setHeader("Cache-Control", "private, no-store");
      res.json({ period, roles: Object.entries(ROLE_LABELS).map(([code, label]) => ({ code, label })), rates: rateResult.rows, staff, payments: paymentsResult.rows });
    } catch (error) { next(error); }
  });

  app.put("/api/payroll/role-rates", requireRole("owner", "admin"), async (req, res, next) => {
    const roleCode = String(req.body?.roleCode || "");
    const amount = Number(req.body?.monthlyAmount);
    let effectiveMonth;
    try { effectiveMonth = String(req.body?.effectiveFromMonth || localMonth()); monthDate(effectiveMonth); }
    catch (error) { return res.status(error.status || 400).json({ error: error.message }); }
    if (!Object.hasOwn(ROLE_LABELS, roleCode)) return res.status(400).json({ error: "Choose a supported staff role." });
    if (!Number.isFinite(amount) || amount < 0 || amount > 1000000) return res.status(400).json({ error: "Enter a monthly salary from R0 to R1,000,000." });
    if (effectiveMonth < localMonth()) return res.status(400).json({ error: "Salary rates can take effect this month or a future month. Earlier payroll periods stay unchanged." });
    try {
      const result = await pool.query("INSERT INTO staff_salary_role_rates(role_code,monthly_amount,effective_from_month,created_by) VALUES($1,$2,$3::date,$4) ON CONFLICT(role_code,effective_from_month) DO UPDATE SET monthly_amount=EXCLUDED.monthly_amount,created_by=EXCLUDED.created_by,created_at=NOW() RETURNING id,role_code,monthly_amount,effective_from_month,created_at", [roleCode, money(amount), monthDate(effectiveMonth), req.user.id]);
      await pool.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'staff-salary-role-rate-set',$2)", [req.user.id, `${roleCode} · ${effectiveMonth} · R${money(amount).toFixed(2)}`.slice(0, 200)]);
      res.setHeader("Cache-Control", "no-store");
      res.json({ rate: result.rows[0] });
    } catch (error) { next(error); }
  });

  app.post("/api/payroll/payments", requireRole(...OFFICE_ROLES), async (req, res, next) => {
    const staffId = String(req.body?.staffUserId || "");
    const amount = Number(req.body?.amount);
    const method = String(req.body?.paymentMethod || "Bank transfer").trim().slice(0, 80) || "Bank transfer";
    const note = String(req.body?.referenceNote || "").trim().slice(0, 500);
    let period;
    try { period = String(req.body?.period || ""); monthDate(period); }
    catch (error) { return res.status(error.status || 400).json({ error: error.message }); }
    if (!/^[0-9a-f-]{36}$/i.test(staffId)) return res.status(400).json({ error: "Choose a staff member." });
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000) return res.status(400).json({ error: "Enter a payment amount greater than R0 and no more than R1,000,000." });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`staff-payroll:${staffId}:${period}`]);
      const memberResult = await client.query("SELECT id,email,role FROM app_users WHERE id=$1 AND role NOT IN ('owner','parent','student') FOR UPDATE", [staffId]);
      if (!memberResult.rowCount) throw Object.assign(new Error("The selected staff account could not be found."), { status: 404 });
      const member = memberResult.rows[0], tasks = await tasksFor(client), calculation = await calculate(client, member, period, tasks);
      if (calculation.monthlySalary === null) throw Object.assign(new Error(`Set the ${ROLE_LABELS[member.role] || member.role} monthly salary before recording a payment.`), { status: 409 });
      const prior = await client.query("SELECT COALESCE(SUM(amount),0)::numeric AS paid FROM staff_salary_payments WHERE staff_user_id=$1 AND period_month=$2::date", [staffId, monthDate(period)]);
      const paid = Number(prior.rows[0]?.paid || 0), balance = money(Math.max(0, Number(calculation.earnedAmount) - paid));
      if (amount > balance) throw Object.assign(new Error(`This payment exceeds the current payable balance of R${balance.toFixed(2)}.`), { status: 409 });
      const inserted = await client.query("INSERT INTO staff_salary_payments(staff_user_id,period_month,role_code,monthly_salary,task_score,earned_amount,amount,payment_method,reference_note,recorded_by) VALUES($1,$2::date,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *", [staffId, monthDate(period), member.role, calculation.monthlySalary, calculation.score, calculation.earnedAmount, money(amount), method, note, req.user.id]);
      await client.query("INSERT INTO app_audit_log(user_id,action,target_key) VALUES($1,'staff-salary-payment-recorded',$2)", [req.user.id, `${staffId} · ${period} · R${money(amount).toFixed(2)}`.slice(0, 200)]);
      await client.query("COMMIT");
      res.status(201).json({ payment: inserted.rows[0] });
    } catch (error) { await client.query("ROLLBACK").catch(() => {}); next(error); }
    finally { client.release(); }
  });

  const selfRoles = [...STAFF_ROLES, "admin"];
  app.get("/api/payroll/me", requireRole(...selfRoles), async (req, res, next) => {
    try {
      const period = String(req.query.period || localMonth());
      monthDate(period);
      if (!STAFF_ROLES.includes(String(req.user.role)) && req.user.role !== "admin") return res.status(403).json({ error: "This account does not have an employee payroll record." });
      const [tasks, memberResult, rates, payments] = await Promise.all([
        tasksFor(pool),
        pool.query("SELECT id,email,role,role_title FROM app_users WHERE id=$1 AND role NOT IN ('owner','parent','student')", [req.user.id]),
        pool.query("SELECT role_code,monthly_amount,effective_from_month FROM staff_salary_role_rates WHERE effective_from_month<=$1::date ORDER BY effective_from_month DESC", [monthDate(period)]),
        pool.query("SELECT p.id,p.period_month,p.monthly_salary,p.task_score,p.earned_amount,p.amount,p.payment_method,p.reference_note,p.recorded_at,p.acknowledged_at,p.acknowledgement_note,rec.display_name AS recorded_by_name FROM staff_salary_payments p LEFT JOIN app_users rec ON rec.id=p.recorded_by WHERE p.staff_user_id=$1 ORDER BY p.period_month DESC,p.recorded_at DESC", [req.user.id])
      ]);
      if (!memberResult.rowCount) return res.status(404).json({ error: "No staff payroll account is linked to this sign-in." });
      const member = memberResult.rows[0], relevantRates = new Map();
      for (const rate of rates.rows) if (!relevantRates.has(rate.role_code)) relevantRates.set(rate.role_code, Number(rate.monthly_amount));
      const calculation = await calculate(pool, member, period, tasks), periodPayments = payments.rows.filter(payment => String(payment.period_month).slice(0, 7) === period), paid = money(periodPayments.reduce((sum, payment) => sum + Number(payment.amount), 0));
      res.setHeader("Cache-Control", "private, no-store");
      res.json({ period, roleLabel: ROLE_LABELS[member.role] || member.role_title || member.role, ...calculation, amountPaid: paid, balance: calculation.earnedAmount === null ? null : money(Math.max(0, calculation.earnedAmount - paid)), payments: payments.rows });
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
      res.setHeader("Cache-Control", "no-store");
      res.json({ payment: result.rows[0] });
    } catch (error) { next(error); }
  });
}

module.exports = { ensurePayrollTables, installPayrollRoutes };
