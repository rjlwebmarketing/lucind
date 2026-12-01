# Setup checklist (Rob)

Do these in order. Each step says what you will have at the end.

## 1. GitHub
1. Create a new **private** repo, e.g. `lucas-go`, under the account/org you want to own it.
2. Put the contents of this folder (backend/, web/, docs/, README.md, .gitignore) in it. Easiest from a terminal in the unzipped folder:
   ```
   git init -b main && git add . && git commit -m "go. platform v1"
   git remote add origin https://github.com/<you>/lucas-go.git && git push -u origin main
   ```
   (or use GitHub's "uploading an existing file" page and drag everything in, keeping the folders.)
3. Done when: the repo shows `backend/server.js`.

## 2. Railway (Lucas Industrial workspace, Pro)
1. New Project → **Deploy from GitHub repo** → pick `lucas-go`. In the service Settings set **Root Directory = `backend`**.
2. In the same project: **+ New → Database → MySQL**.
3. On the backend service → Variables, add:
   - `MYSQL_URL` = reference the MySQL service's `MYSQL_URL` (Railway's "Add Reference")
   - `APP_URL` = `https://go.lucasindustrial.us`
   - `ALLOWED_ORIGINS` = `https://go.lucasindustrial.us`
   - `BUILDER_EMAIL` = your email, `BUILDER_NAME` = Rob, optional `BUILDER_USERNAME` (defaults to the part of your email before the @)
   - `BUILDER_INITIAL_PASSWORD` = a temporary password you will change at first sign-in (or leave blank and read the one-time setup link in the deploy log)
   - `MAIL_PROVIDER` = `resend`, `RESEND_API_KEY` (step 4), `MAIL_FROM` = `Lucas Industrial <no-reply@lucasindustrial.us>`
   - PM module (set these in the Railway Variables; none of these are needed to sign in):
     - `ANTHROPIC_API_KEY` (Logistics AI / assistant), optional `AI_ALLOWED_MODELS`
     - `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, optional `DRIVE_TOKEN_KEY` (Google Drive archive)
     - `PUBLIC_BACKEND_URL` = `https://goapi.lucasindustrial.us/pm` (used to build the Google redirect address)
     - `PACKET_TZ` = `America/New_York`
4. Settings → Networking → **Generate Domain** (test it: `https://<it>.up.railway.app/api/health` should say ok), then **Custom Domain** = `goapi.lucasindustrial.us`. Railway shows a CNAME target.
5. Done when: `/api/health` answers `{"ok":true}`.
6. After the first successful sign-in you may delete `BUILDER_INITIAL_PASSWORD`.

## 3. SiteGround DNS (lucasindustrial.us)
- `goapi` → CNAME → the target Railway gave you.
- `go` → the front end. Easiest: in Site Tools create the **subdomain** `go.lucasindustrial.us`, then upload the **entire contents of `web/`** (index.html, config.js and the `pm/` folder) into its folder (File Manager or FTP). HTTPS is automatic (Site Tools → Security → SSL → Let's Encrypt for the subdomain).
- Before uploading, open `web/config.js` and confirm `API` is `https://goapi.lucasindustrial.us`.

## 4. Email (password resets and invites)
1. Create a Resend account (free tier is plenty for 10 users), add the domain `lucasindustrial.us`.
2. Resend lists DNS records (SPF/DKIM TXT/CNAME). Add them in SiteGround → Site Tools → Domain → DNS Zone Editor. **Do not remove your existing SPF record; merge** Resend's include into it (one SPF record per domain).
3. When Resend shows "Verified", create an API key and put it in Railway as `RESEND_API_KEY`.
4. Test: sign-in page → Forgot password → your address.

## 4b. Google Drive (only if you use the archive)
In Google Cloud Console → your OAuth client → add this **Authorized redirect URI**:
`https://goapi.lucasindustrial.us/pm/api/archive/drive/callback`
Then, in the app, Builder → Drive → Connect.

## 5. First sign-in
Open https://go.lucasindustrial.us → sign in as Builder (username or email) → set your own password → Users & Access → add people.

## Keys and who owns what (keep this list current)
| Thing | Owner | Where |
|---|---|---|
| GitHub repo | Rob | github.com |
| Railway project + MySQL | Rob (billed to Lucas Industrial) | Railway workspace |
| Domain / DNS / front-end hosting | Rob | SiteGround |
| Email sending | Rob | Resend |
| Builder login | Rob | the app |
Write down where recovery codes for each account are stored. If you are unreachable, the Owner has no admin power by design; consider naming a second Builder you trust.

## Usernames
Everyone signs in with a **username** (or their email) plus password. When you add a person you pick the username (blank = the part of their email before the @, e.g. `mlucas`). Usernames are lowercase and unique; the **email** is still required because password-reset and invite links go there. You can rename a username later under Manage.

## Sign in with Google (v10.10.0)
Railway variables (all optional if already set):
- `GOOGLE_ALLOWED_DOMAIN` = `lucasindustrial.us` (default if left out)
- `GOOGLE_SIGNIN_CLIENT_ID` = the Google OAuth web client ID (if left out, the Drive client ID `GOOGLE_OAUTH_CLIENT_ID` is used)
Google Cloud: the OAuth client needs `https://go.lucasindustrial.us` under Authorized JavaScript origins; set the consent screen to Internal.
Google Admin console: require 2-step verification for the organization.
Every person must be added in Users & Access first (Google sign-in never creates accounts). The Builder always keeps a password sign-in.

## Onboarding a new employee (v10.10.2)
1. **Office/IT:** create the person's company Google account (Workspace Admin console). While Google sign-in is in Testing, also add the address under Google Auth Platform, Audience, Test users.
2. **The person:** goes to go.lucasindustrial.us and chooses Sign in with Google. They see "Your account is not set up yet. A request has been sent to the office."
3. **Builder and Owner are told:** a toast in the app (to anyone holding Users & Access at write level) and an e-mail to every active Builder and Owner. One request per address; trying again never re-alerts.
4. **Builder or Owner:** Users & Access, "Waiting for access", Set up access. The form is pre-filled with the name and address; pick the main role and any "also does" roles, Give access. The request closes and the toast clears.
5. **The person:** signs in again with Google. They land in the branch of their role.
- Not someone you know: Decline. They stay locked out and are not re-alerted.
- Only verified company-domain accounts can raise a request. Outside accounts and forged tokens are refused without a trace in the list.
- Leaving: suspend the Google account AND turn the person off in Users & Access (that ends their sessions).
- The back door (Builder, and any password exception) is at /login/sassy and is never linked from the sign-in page.
