-- Customer country, for the bill-to and address blocks on export (international) invoices.
alter table accounts add column if not exists country text;
