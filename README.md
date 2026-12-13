# Tasrif Coaching Home — Secure Portal

Admin / Staff / Student login system. Passwords are stored encrypted (scrypt), permissions are enforced on the **server**, not just in the screen.

## Roles
| | Admin | Staff / Teacher | Student |
|---|---|---|---|
| Give or change discount / fees | ✅ | ❌ (new admissions get discount 0, fee = batch fee) | ❌ |
| Edit / delete students, batches, payments, exams, settings | ✅ | ❌ | ❌ |
| Admit student, take payment, attendance (today only), enter NEW marks, homework | ✅ | ✅ | ❌ |
| Publish results to students | ✅ | ✅ | ❌ |
| Expenses, reports, users, activity log, backup/restore | ✅ | ❌ | ❌ |
| See own results, dues, payments, exam schedule, homework, upload homework | – | – | ✅ (only own data) |

## Setup (one time)
1. **Supabase** (free): create a project (choose region *Singapore*). Open *SQL Editor → New query*, paste all of `setup.sql`, press **Run**.
   Then *Project Settings → API*: copy **Project URL** and the **service_role** secret key. ⚠️ Never put this key in any file or GitHub — only in Vercel.
2. **GitHub**: delete the old `index.html` from your repo and upload the contents of this folder (`api/` (with `_lib` inside), `public/`, `package.json`, `vercel.json`, `setup.sql`).
3. **Vercel**: import the repo (Framework Preset: **Other**). Add *Environment Variables*:
   - `SUPABASE_URL` = Project URL
   - `SUPABASE_SERVICE_KEY` = service_role key
   - `SESSION_SECRET` = any random text, 40+ characters
   - `SETUP_KEY` = a long secret word only you know (used once)
   Optionally *Settings → Functions → Region* = Singapore (sin1). Click **Deploy** (redeploy after adding variables).
4. Open your site → the **first-time setup** screen appears → enter `SETUP_KEY`, create the Admin ID + password. This screen disappears forever after the first admin exists.
5. Admin: *Settings & Backup → Restore backup* to bring in your old data (the `.json` backup from the old app). Then *Users & Access → Create logins for all students* and print the login slips.

## Daily use
- Give staff accounts from **Users & Access**. Every new user must set their own password at first sign-in.
- Forgot password → admin presses the key button (reset) and gives the new temporary password.
- Students open the same website, sign in, and are taken to the Student Portal.
- Results become visible to students only after you press **Publish to students** on the exam.
- **Activity Log** shows who did what (discounts and blocked attempts highlighted).

## Good to know
- Uploads (homework): JPG/PNG/PDF, max 3 MB each (photos are shrunk automatically). Files live in the database; Supabase free plan has 500 MB, and may pause after about a week of no use (press *Restore* in Supabase).
- 6 wrong passwords lock that ID for 15 minutes (protects against guessing; the admin can reset to unlock).
- Sessions end after 12 hours or 30 minutes of inactivity. Keep downloading an offline backup regularly.
- Backups do not contain homework attachments.

## For developers
`node dev/server.js` runs locally with a JSON file as database (setup key `dev-setup`). `node tests/api.test.js` (permissions) and `node tests/e2e.js` (browser, needs Playwright). `dev/build_app.py` regenerates `public/app.html` from the original single-file app.
