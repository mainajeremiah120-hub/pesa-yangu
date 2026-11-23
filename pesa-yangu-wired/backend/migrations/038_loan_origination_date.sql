-- Migration 038: the date a loan was actually taken out / given, separate
-- from next_due_date / due_date (repayment deadlines) and from created_at
-- (when the Pesa Yangu record was made — not editable, and often different
-- from the real-world date when someone backdates a loan they took out or
-- gave earlier). Andrew: "when he wants to edit a loan there's no place to
-- edit date, or for date" — there was genuinely nowhere to set this.
--
-- Backfilled from created_at for existing rows so old loans don't suddenly
-- show a blank/placeholder date, then defaulted to CURRENT_DATE going
-- forward so new loans get today unless the form sends an explicit date.

ALTER TABLE loans ADD COLUMN IF NOT EXISTS loan_date DATE;
UPDATE loans SET loan_date = created_at::date WHERE loan_date IS NULL;
ALTER TABLE loans ALTER COLUMN loan_date SET DEFAULT CURRENT_DATE;
ALTER TABLE loans ALTER COLUMN loan_date SET NOT NULL;

ALTER TABLE loans_given ADD COLUMN IF NOT EXISTS loan_date DATE;
UPDATE loans_given SET loan_date = created_at::date WHERE loan_date IS NULL;
ALTER TABLE loans_given ALTER COLUMN loan_date SET DEFAULT CURRENT_DATE;
ALTER TABLE loans_given ALTER COLUMN loan_date SET NOT NULL;
