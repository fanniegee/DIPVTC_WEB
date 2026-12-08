BEGIN;
CREATE TABLE IF NOT EXISTS learner_payment_balance_adjustments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id UUID NOT NULL REFERENCES students(id) ON DELETE RESTRICT,
  period_key CHAR(7) NOT NULL CHECK (period_key ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  reason VARCHAR(1000) NOT NULL,
  created_by UUID REFERENCES app_users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reversed_at TIMESTAMPTZ,
  reversed_by UUID REFERENCES app_users(id)
);
CREATE INDEX IF NOT EXISTS learner_payment_balance_adjustments_student_period_idx
  ON learner_payment_balance_adjustments(student_id,period_key) WHERE reversed_at IS NULL;
COMMIT;
