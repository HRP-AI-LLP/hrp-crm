-- Automatic payment-due reminders: remember the last day a reminder went out for an invoice so the
-- cron sends at most one per day and follows the cadence (3 & 1 days before due, on the due date, then
-- weekly while overdue). Reminders are ON by default (opt-out via tenants.settings.billing.paymentReminders = false).
alter table invoices add column last_payment_reminder_on date;
create index invoices_reminder_due on invoices (tenant_id, due_date)
  where doc_type = 'tax_invoice' and status in ('issued', 'partially_paid') and deleted_at is null and balance_due > 0;
