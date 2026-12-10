BEGIN;

CREATE TABLE IF NOT EXISTS staff_salary_role_rates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  role_code VARCHAR(32) NOT NULL,
  monthly_amount NUMERIC(12,2) NOT NULL CHECK (monthly_amount >= 0),
  effective_from_month DATE NOT NULL,
  created_by UUID REFERENCES app_users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(role_code, effective_from_month),
  CHECK (EXTRACT(DAY FROM effective_from_month) = 1)
);

CREATE TABLE IF NOT EXISTS staff_salary_payments (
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
);

CREATE INDEX IF NOT EXISTS staff_salary_payments_staff_period_idx
  ON staff_salary_payments(staff_user_id, period_month, recorded_at DESC);
CREATE INDEX IF NOT EXISTS staff_salary_rates_role_period_idx
  ON staff_salary_role_rates(role_code, effective_from_month DESC);

COMMIT;
