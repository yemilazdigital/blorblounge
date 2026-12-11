# BilorB Lounge & Restaurant

The public homepage accepts table requests. The guest menu at `/menu` lists available items, and `/staff` is the staff sign-in and operations dashboard. Use the [menu QR code](public/menu-qr.svg) on table cards once the production domain is live.

## Local preview

Use Node.js 22 or newer. There are no npm dependencies.

```powershell
node --env-file=.env.local build.mjs
npm.cmd start
```

Open `http://127.0.0.1:4173`. If you have no local configuration, `npm.cmd run build` builds a preview with online features disabled. To enable them, create an ignored `.env.local` containing `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` for the BilorB project. The generated browser configuration contains only publishable credentials.

## Supabase setup

1. In the BilorB project, run [the initial migration](supabase/migrations/202612100001_initial.sql) once through the SQL Editor or your normal migration workflow. It creates the guest and staff data, seeds the menu categories, and applies row-level access policies.
2. Configure email/password authentication for staff, and disable public Auth sign-ups. In Authentication > Users, create the first staff sign-in account with bilorblounge@gmail.com. Set its password in Supabase.
3. In the SQL Editor, link that account to the admin role. Replace the example address with the email used in Authentication.

```sql
insert into public.staff_profiles (id, name, role)
select id, 'BilorB Administrator', 'admin'
from auth.users
where lower(email) = lower('bilorblounge@gmail.com');
```

Apply [the staff account provisioning migration](supabase/migrations/202612100009_staff_account_provisioning.sql) before enabling account creation. In **Administration → Access**, an admin sets a staff member’s email, name, role and initial password. The admin shares that password privately. Signed-in team members can update their password under **Account → Change password**. Use **Link existing account** to give an existing confirmed Supabase account a staff profile.

Apply the [Server role migration](supabase/migrations/202612110006_server_role.sql) after the earlier staff-management migrations. Assign the **Server** role to waiters and waitresses in Staff Accounts and Roles. Active servers appear automatically in the **Server Register** and the **Sales** dropdown. Existing sales keep their original register links.

Bookings are manual requests. Staff call the guest and update the reservation. Opening hours and seating capacity are pending venue confirmation. Inventory changes are recorded manually and the daily report uses the Africa/Lagos business date.

## Cloudflare Pages

Use GitHub Desktop to publish to `yemilazdigital/blorblounge`. In Cloudflare Pages, connect that repository and select its production branch. Set the build command to `npm run build` and the output directory to `dist`. Configure `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` as build variables. Preview builds without those variables can show the layout without writing to production.

For staff account creation, add the Supabase legacy `service_role` key as the encrypted `SUPABASE_SERVICE_ROLE_KEY` secret in the Pages project's **Settings → Variables and Secrets**, then deploy. The Pages Function uses the secret server-side. The static local preview does not run Pages Functions.

Test the Pages URL with a sample reservation and separate accounts for each staff role. Once the Cloudflare zone is active for `bilorblounge.com`, add the domain in the Pages **Custom domains** settings. Preserve any existing DNS records when moving the nameservers from Namecheap. Scan the printed QR proof against the live site before placing it on tables.

[Cloudflare Pages build settings](https://developers.cloudflare.com/pages/configuration/build-configuration/) · [Git integration](https://developers.cloudflare.com/pages/configuration/git-integration/)


## Homepage displays

Apply [the homepage display migration](supabase/migrations/202612100002_homepage_display.sql) in Supabase before deploying this update. This creates the display settings and the public image bucket with admin-only uploads. The displays start turned off.

In the Team Portal, an admin can open **Homepage** under **Administration**. Enter one announcement per line, up to ten. For the featured display, choose the text, color, picture, placement, and optional button. Select the displays to show, then save. Uploaded feature pictures are public. Use JPEG, PNG, or WebP up to 3 MB.

## Job roles

Apply [the job roles migration](supabase/migrations/202612100004_job_roles.sql) before deploying the role-based Team Portal. In **Administration → Access**, an admin can register an authenticated staff account or change its job role. Team members should sign out and back in to refresh their workspace after a role change.

| Role | Workspace |
| --- | --- |
| Admin | Management tools, guest menu, homepage displays, and staff role assignment |
| Manager | Sales, reservations, inventory, Server Register, reports, audit and team activity |
| Cashier | Sales, reservations, and till handovers |
| Server | Table service, guest requests and handovers |
| Snooker attendant | Game House table sessions, equipment issues and handovers |
| Cook / Chef | Prep or kitchen updates, ingredient shortages and handovers |
| Bartender | Bar service, stock shortages and handovers |
| Driver | Trips, vehicle issues and handovers |
| Security | Patrols, incidents and handovers |
| General staff | Existing sales and reservations access, plus a general work log |

Every role can check in and out. Work logs are visible to their author and to managers and admins. The specialist work logs record updates for the team and do not change inventory, book snooker tables, or record payments.

## Weekly programme

Apply [the weekly programme migration](supabase/migrations/202612100005_weekly_programme.sql) before deploying the homepage events section. Admins and managers can open **Management → Weekly Programme** in the Team Portal, select a day, and enter the event, time, details, and optional label. Check **Show on homepage** to publish that day. Only published days appear, and the section stays hidden until at least one day is published. This is a recurring weekly schedule.
