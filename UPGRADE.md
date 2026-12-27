# Upgrade 1
1. Export your live database first (TiDB Cloud export or mysqldump).
2. Set ADMIN_PASSWORD (new, required) and DB_PASSWORD (no longer written in the code). DB_HOST/DB_USER/DB_NAME are as before.
3. `npm install`, then `npm start` (on Render: push and redeploy). Admin pages ask for user `admin` and ADMIN_PASSWORD.

On start it adds columns and the member_audit table, and keeps one-time copies members_backup_v2 and attendance_backup_v2.
Visitors with 4+ attendance days are converted on that first start.
Change your old database password and PINs, as they were in the code.
