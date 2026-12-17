# Inventory App: phases 1 and 2, plus documents (landlord check-in, tenant review and signing)

> **Live app:** https://inrsiproperty.github.io/Inventory/ · repository `inrsiproperty/Inventory` · Entra app "Inventory App" in Default Directory, client ID `d2439f50-4c9e-4165-be02-46d81a73875a` (built into `src/lib/config.ts`). Setup below is already done; it's kept for reference.

Inventory App is a phone-first web app (PWA) for photo-evidenced property inventories. Everything is saved on the phone first, then synced to the landlord's own OneDrive. There's no app server.

Phase 1 covers sign-in, properties, tenancies, rooms and items from UK templates, walk-through photo capture, condition ratings, Report issue, meters, keys, safety checks and documents, offline save with OneDrive sync, and PDF export.

Stack (as specified): React + TypeScript + Vite PWA (vite-plugin-pwa), MSAL.js, Microsoft Graph, Dexie/IndexedDB, pdf-lib, browser-image-compression and Tailwind CSS.

---

## Set it up (about 20 minutes, one time)

You'll need:

- the Microsoft account whose OneDrive will hold the data (your Microsoft 365 Personal account)
- a free GitHub account.

Your app address will be `https://YOUR-GITHUB-NAME.github.io/inventory-app/`. Work this out first, because both Microsoft and GitHub need it. It ends with a `/`.

### Step 1: Get a Microsoft Entra directory (only if you don't have one)

Since June 2024, Microsoft requires every new app registration to live inside a directory (tenant), even for personal accounts. If you open the Entra admin centre and it says you have no directory, or that you are in "Microsoft Services", create one for free:

1. Go to https://azure.microsoft.com/free and sign up with your Microsoft account. Microsoft may ask for a card to confirm your identity. Registering an app is free.
2. Sign-up creates a "Default Directory" for you.

The Microsoft 365 Developer Program is another free way to get a directory.

### Step 2: Register the app in Microsoft Entra

1. Go to https://entra.microsoft.com and sign in.
2. Open **App registrations**. Search for it in the top bar, or go to **Entra ID → App registrations**. Click **New registration**.
3. **Name:** `Inventory App`
4. **Supported account types:** choose **Accounts in any organizational directory (Any Microsoft Entra ID tenant – Multitenant) and personal Microsoft accounts (e.g. Skype, Xbox)**.
5. **Redirect URI:**
   - Platform: **Single-page application (SPA)**. Don't choose "Web".
   - Address: `https://YOUR-GITHUB-NAME.github.io/inventory-app/`, with the trailing `/`.
6. Click **Register**.
7. On the **Overview** page, copy the **Application (client) ID** (it looks like `1b2c3d4e-…`) and keep it for Step 4.
8. Open **API permissions → Add a permission → Microsoft Graph → Delegated permissions**. Tick **Files.ReadWrite.All** and **offline_access**. **User.Read** is already there. Click **Add permissions**. Personal accounts don't need admin consent; you'll approve access yourself the first time you sign in.
9. Optional, for trying it on a computer: open **Authentication** and, under Single-page application, add `http://localhost:5173/`.

Leave **Certificates & secrets** alone. A phone app must never have a client secret.

### Step 3: Put the code on GitHub

1. Sign in at https://github.com and click **New repository**.
2. Name it exactly `inventory-app`, set it to **Public** (free GitHub Pages needs a public repository), and don't add a README. Click **Create repository**.
3. Unzip `inventory-app.zip` on your computer.
4. On the new repository page, click **uploading an existing file**. Drag in **everything inside** the unzipped `inventory-app` folder, then click **Commit changes**.
   - The `.github` folder is hidden by default. On a Mac, press **Cmd + Shift + .** in Finder to show it. On Windows, choose **View → Show → Hidden items**. It must be uploaded, because it holds the publishing workflow.
   - If it didn't upload: click **Add file → Create new file**, type `.github/workflows/deploy.yml` as the name, paste in the contents of that file from the zip, and commit.

### Step 4: Turn on GitHub Pages and give it your client ID

1. In the repository, go to **Settings → Pages**. Under **Build and deployment → Source**, choose **GitHub Actions**.
2. Go to **Settings → Secrets and variables → Actions → Variables** tab and click **New repository variable**.
   - Name: `MSAL_CLIENT_ID`
   - Value: the Application (client) ID from Step 2.
3. Go to the **Actions** tab, click **Deploy to GitHub Pages**, then **Run workflow**. After about two minutes you get a green tick and your link: `https://YOUR-GITHUB-NAME.github.io/inventory-app/`.

Every later upload of changed files to the repository republishes the site automatically.

### Step 5: Put it on your phone

- **iPhone:** open the link in **Safari**, tap **Share → Add to Home Screen**, then open it from the home-screen icon.
- **Android:** open the link in **Chrome**, tap **⋮ → Install app** (or **Add to Home screen**).

Then tap **Sign in with Microsoft** and approve OneDrive access once. Your OneDrive now has a **Property Inventories** folder, and each property gets its own subfolder when you add it.

> **Azure Static Web Apps instead of GitHub Pages?** It works too. Create a Static Web App linked to the same repository, with app location `/` and output location `dist`. Use its `https://….azurestaticapps.net/` address as the Entra redirect URI, and set `VITE_MSAL_CLIENT_ID` as a build environment variable.

---

## Using it

1. **Add property**: enter the address, postcode, flat or house, bedrooms and furnishing.
2. **New tenancy**: enter tenant names and emails, the start date, and optionally the end date and deposit scheme reference.
3. **Start check-in**: untick any rooms the property doesn't have. Meters, keys, safety checks and documents are always added.
4. **Walk-through**: the camera opens, and for each item you snap one or more photos, tap a condition, then **Next item**.
5. Use the item screens for cleanliness, notes, descriptions, meter readings, key counts, safety tests and documents.
6. **Report issue**: the button on the home screen, or "Report issue with this item" / "Report issue in …" on item and room screens (those file it against that item or room). Optional photo, then the issue type, then **Save**.
7. **PDF**: generate the report, which saves to the inventory's `exports` folder in OneDrive. You can open or share it from the phone.

Everything works with no signal. The cloud icon at the top of each screen shows what's waiting to upload. On iPhone, keep the app open until it shows **All saved to OneDrive**, because iPhone web apps can't upload in the background.

---

## Phase 2: tenant review and signing

**Landlord**
1. On the property page, tap **Send to tenant**. That tenancy's folder in your OneDrive (not the whole property) is shared with each tenant's email (edit access, Microsoft sign-in required), and Microsoft emails them an invitation. The app then shows a link: send it by text or email too, because it opens the app straight on the inventory. The 7-day review window starts now.
2. Disputes show as a red badge on the property and the inventory. Open **Issues and disputes**. On each dispute you can **reclassify** the item there and then by tapping the new condition, and you don't need to reply. Or keep the rating and reply. Either resolves it, and the tenant sees what you did.
3. Tap **Review and sign**, tick the box, type your name and sign with your finger. Once everyone has signed the same version, your phone locks the inventory: it becomes read-only, gets a content fingerprint and a lock date, and the signed PDF is saved to `exports/` in OneDrive.
4. The signed PDF is then **emailed to each tenant** from your own Microsoft email address, with a copy to you. The first time, the app asks you to **Allow emailing**, which is a one-off Microsoft permission to send mail; tenants are never asked for it. If the PDF is too big to attach (over about 2.8 MB), the email carries a copy with smaller photos and says the full-quality PDF is in the shared folder. You can also email any PDF from **Export and share**, and turn the automatic email off in Settings.
5. If the tenant hasn't signed when the 7 days are up, you can lock it as "issued, not signed by tenant". This is recorded on the PDF.
6. At the end of the tenancy, tap **Remove access** next to the tenant on the property page (keeps their name on the tenancy), or the bin icon to **delete the tenant** from the tenancy altogether. Either way OneDrive stops their access straight away. They keep anything already on their phone, and anything they signed stays in the record.

**Tenant**
1. Open the link, read the privacy notice, and sign in with the invited email. Gmail or any other address works: tap **Use Gmail or another email** and Microsoft signs you in, or sets up a free Microsoft account for that same address (it emails a code to check it's yours).
2. Tap **Review items**. On each item, tap **Agree**, which moves you on to the next one, or **Something's not right**, which asks for a short reason and ideally a photo. You can also add photos, notes and issues.
3. **Issues and disputes** lists your disputes in two groups, waiting for the landlord and resolved. Each resolved one says what happened, for example "Landlord changed the rating from Good to Poor" or the landlord's reply.
4. Tap **Review complete: sign**. If anything changes after you sign, you'll be asked to sign again, because a signature only counts for the exact content it signed.

**Rules the app enforces**
- Only the landlord can set ratings or change rooms and items. Only tenants can agree or dispute.
- Nobody can delete anything. You can hide your own entry, but it stays in the history and in the PDF's appendix.
- After locking, anything new is a dated **post-sign note** or issue, and it's kept separately from the signed content.

**What OneDrive sharing allows, and how the app handles it.** OneDrive has no "add only" permission, so a tenant with edit access could change files directly in the OneDrive app. The app handles this:
- It ignores any rating, room or item change that isn't from the landlord. It also flags entries whose OneDrive "created by" doesn't match the author they claim.
- It ignores `property.json`, `tenancy.json` and `inventory.json` unless the landlord last saved them.
- It re-uploads any entry file that gets deleted.
- Photos the landlord's phone has already handed over to OneDrive can only be recovered from the landlord's OneDrive recycle bin.

## December additions

**Sign in with Gmail or any email.** The app keeps everything in OneDrive, so Microsoft handles sign-in, but nobody needs an Outlook address. **Use Gmail or another email** sends people to Microsoft with their address filled in; Microsoft signs them in, or offers to create a free Microsoft account for that same address. A "Sign in with Google" button isn't possible, because Google accounts can't open OneDrive. (A Google Drive version of the app would be a separate piece of work.)

**Deleting.** Each is behind a confirmation; things with signed inventories need "DELETE" typed.
- *Tenant*: bin icon next to their name on the property page, or **Delete tenant** on the tenancy form. Takes them off the tenancy and ends their OneDrive access.
- *Tenancy*: **Delete tenancy** at the bottom of the tenancy form. Deletes it with its inventories, photos and signatures.
- *Property*: **Delete property** at the bottom of Edit property. Deletes everything for it, including private documents, and ends all tenant access.
- In OneDrive, deleted folders go to your **recycle bin**, so a mistake can be undone there. A tenant can also remove a property from their own phone.

**Choosing where the OneDrive folder goes.** Settings → **OneDrive folder** → **Change location**. Browse your OneDrive (you can make a new folder), then **Put it in …**. The app moves its "Property Inventories" folder with everything inside. Folder ids don't change, so sync, tenant access and join links keep working. The choice is saved in the app's own OneDrive folder (`Apps/Inventory App/location.json`), so your other phones follow it.

**Documents.** Each property has a **Documents** page:
- Add PDFs, photos or Office files: gas safety, EICR, EPC, How to Rent, deposit certificate, licences, manuals, Right to Rent checks and more, with issue and expiry dates (common ones suggest the expiry). Expired or soon-to-expire documents are flagged on the Documents page, the property page and the home screen.
- **Tenancy agreements belong to a tenancy.** Each tenancy card on the property page has **Add tenancy agreement**; it goes to everyone on that tenancy and nobody else.
- **Issue to** each document: everyone on a tenancy, or particular tenants of it (e.g. a Right to Rent check to just that person). Untick to take it back, then **Save who gets it**. Documents you don't issue stay private.
- Each tenant gets read-only copies in a OneDrive folder only they can open, and sees them in the app. They tap **I've received this**; you see who has confirmed.
- **Email tenants** sends each tenant only the documents issued to them, from your own email (files too big to attach are listed instead).
- A checklist for England or Scotland (picked from the postcode, changeable). A starting list, not legal advice.

**Official documents, kept up to date automatically.** Every new tenancy gets the latest official documents, issued to everyone on it, with the version recorded:
- England: *Assured periodic tenancies: a guide for tenants* (GOV.UK's current guidance; How to Rent is now only kept for older cases).
- Scotland: the *Easy Read Notes* (model agreement) or the *Supporting Notes* (your own agreement), as set in Settings → Official documents.
- The *Renters' Rights Act Information Sheet 2026* is available to add by hand (it's only for tenancies that started before 1 May 2026).

How it works: browsers can't download from GOV.UK or gov.scot directly, so a GitHub Action (`scripts/fetch-gov-docs.mjs`, part of the deploy workflow) checks them **every day at 05:17 UTC**, saves any new version in `public/gov-docs/` with a `manifest.json` (version date, SHA-256, source), and republishes the app. If a site can't be read, the last good copy is kept. The Documents page shows, for each running tenancy, whether it has the latest version, with **Give new version** when something changes (the old copy stays in your library as a record and is taken back from tenants). Turn the automatic adding off in Settings. Crown copyright, reused under the Open Government Licence v3.0.

## Sharing, security and privacy

**Who can see what in your OneDrive**
- The **property folder is never shared**. Each **tenancy folder** is shared (edit) only with that tenancy's tenants, so a new tenant can't see earlier tenancies.
- Your **document library** (`documents/`) is never shared. Issued documents are **copies** in `issued/{tenancy}/{tenant}/`, shared **read-only** with that one tenant.
- A copy of each **signed PDF** is kept in `records/`, which tenants can't reach.
- Properties shared the old way (whole property folder) are moved automatically the next time your phone syncs: tenants get their tenancy folder instead, and their app switches over by itself. Old links stop working, so use **Show the tenant's link again** if someone needs it.

**Who has access** (property page) reads every share from OneDrive and flags anything unexpected, such as someone who isn't on the tenancy, a share made outside the app or an "anyone with the link" share, with a button to remove it. It also lists files that someone other than you **changed, deleted or added** in the tenancy folders.

**Other protections**
- The app refuses to move its main folder into a folder that's shared with other people.
- **Sign out and remove everything from this phone** (Settings) clears all data the app keeps on the phone.
- A Content Security Policy only lets the app run its own code and talk to Microsoft sign-in, Graph and OneDrive.
- Sign-in tokens are kept only for the browser session. There's no app server: data goes only between the phone and Microsoft.

**Limits to know about**
- Tenants need edit access to their tenancy folder to add photos, notes and signatures, so they could also change or delete files there using the OneDrive app. The app ignores changes to the files that matter (ratings, rooms, items, tenancy details), puts deleted entries back, flags anything else in **Who has access**, and the signed PDF is protected by its fingerprint, the copy in `records/` and the email to everyone. Deleted photos can be restored from your OneDrive recycle bin.
- Microsoft only offers "access to all files you can reach" (Files.ReadWrite.All), not "just this folder", for writing to someone else's shared folder. So tenants grant the app that permission too. The app only ever opens the folders shared with them, but it matters that the published code is trustworthy: keep two-step sign-in on the GitHub account that publishes it.
- Joint tenants can see each other's names and email addresses on the tenancy, and the dates each confirmed receiving documents (not the titles of documents issued only to the other person).
- Data on the phone is stored by the browser without extra encryption: use a phone passcode, and the remove-everything option before handing a phone on.
- Keep documents only as long as you need them. For example, Right to Rent copies are normally kept for the tenancy plus one year. The app doesn't delete them automatically.

## How it stores data

```
OneDrive/Property Inventories/                         (or wherever you moved it; never shared)
  _app/settings.json                                   templates, photo settings
  {address-slug}_{propertyId}/                         one folder per property (never shared)
    property.json
    documents/doc_{id}.json + {id}_{file name}         your document library (never shared)
    issued/{tenancyId}/{tenant}/                       copies issued to ONE tenant (read-only, only them)
    records/{tenancyId}/                               your copy of each signed PDF
    tenancies/{tenancyId}/                             shared (edit) with this tenancy's tenants only
      tenancy.json, property.json (copy for tenants)
      receipts/receipt_{docId}_{userId}.json           tenants' "I've received this"
    tenancies/{tenancyId}/inventories/{type}_{date}_{inventoryId}/
      inventory.json                                   rooms and items (landlord only, written with If-Match)
      entries/{timestamp}_{authorId}_{entryId}.json    one small file per change, written once, never edited
      photos/{room}/{item}/{timestamp}_{photoId}.jpg   ≤2560 px, under 2 MB, date-stamped
      signatures/{role}_{name}_{timestamp}.png
      exports/Inventory_{address}_{type}_{date}_v{n}.pdf
```

- Every change (a rating, note, photo, issue or room/item edit) is an **entry**. The current state is rebuilt by replaying the entries, so nothing is overwritten.
- Each photo's SHA-256 fingerprint and three timestamps are kept: camera time (EXIF, for gallery photos), app time, and OneDrive's created time.
- Photos are uploaded with `conflictBehavior=fail`, so a retried upload can never replace a file. Files over 4 MB (in practice only PDFs) use a resumable upload session.
- New changes are pulled with Graph **delta** on each property folder, so a second phone restores everything.
- Uploads retry with back-off. The full-size photo is removed from the phone only after OneDrive confirms it, and a thumbnail stays.

## Code layout

```
src/lib/       config, types (data model), db (Dexie), auth (MSAL), graph (OneDrive), sync, root (folder location),
               documents, email, actions (all changes), state (replay), photos (resize + stamp), exif, pdf, paths, templates
src/screens/   Welcome, Properties (+ property, tenancy, start check-in), Inventory (overview, room,
               item, issues, export), Documents, Sign, Join, Settings (sync, OneDrive folder, photos, templates)
src/components ui kit, Camera (in-app camera, burst and walk-through), Overlays (Report issue,
               photo viewer), SyncBadge
test/          end-to-end test harness (see below)
```

## Develop on a computer

```bash
npm install
echo "VITE_MSAL_CLIENT_ID=your-client-id" > .env.local
npm run dev          # http://localhost:5173/  (add this redirect URI in Entra, Step 2.9)
npm run build        # production build in dist/
npm run typecheck
```

## Tests

`test/e2e3.mjs` tests the December additions with a landlord, two joint tenants and a second landlord phone: the Report issue button, Gmail sign-in, moving the OneDrive folder, tenancy agreements and per-tenant issuing (checked directly against OneDrive's permissions), un-issuing, per-tenant emails, the access check, the shared-folder guard, moving old properties to per-tenancy sharing, deleting, wiping a phone, and the Content Security Policy.

`test/e2e2.mjs` tests phase 2 with three phones (landlord, tenant and an uninvited stranger) on a simulated OneDrive that enforces sharing permissions. It covers invite, join, simultaneous edits, disputes, forged and deleted files, signing, locking and removing access.

`test/e2e.mjs` drives the app in a phone-sized Chromium (Playwright) with a fake rear camera and an in-memory OneDrive (`test/mock-graph.mjs`) that behaves like Microsoft Graph. It checks the phase 1 acceptance criteria, plus an eTag conflict and a second-phone restore. `test/check_outputs.py` checks the burned-in date stamp on every photo, and checks that the PDF is valid and renders with PDFium and Poppler.

The harness was built where npm packages couldn't be downloaded. So `test/build.mjs` bundles the real source with esbuild, and swaps in small stand-ins (`test/stubs/`) for Dexie, MSAL, browser-image-compression and the PWA plugin. To run it:

```bash
python3 test/make_fixtures.py
node test/build.mjs && node test/e2e.mjs && python3 test/check_outputs.py
```

(`test/build.mjs` expects esbuild, tailwindcss, react, react-dom, pdf-lib and playwright in `test/node_modules`.)

## Known limits

- **Sign-in each time the app is reopened.** Per the spec, tokens are kept in session storage. Closing the app forgets them, so you tap "Sign in to sync" (one tap, no password if Microsoft remembers you). Your data is always on the phone, and the app opens and works offline without signing in. Switching MSAL's `cacheLocation` to `localStorage` in `src/lib/auth.ts` would remove this prompt, but tokens would then stay on the device longer.
- **A new phone restores entries one file at a time.** Restoring about 250 entries takes a few hundred small requests. Graph `$batch` could speed this up later.
- **Finding a shared folder needs the link.** Microsoft has retired its "shared with me" lookup, so a tenant opens the property through the app link, which carries the folder's location. If they lose it, the landlord can tap "Show the tenant's link again".
- **Tenants' changes arrive by folder listing.** On a folder shared from someone else's OneDrive, the app uses Graph delta where Microsoft allows it. Otherwise it lists the folder, which takes a few more requests per sync.
- **The signed PDF is made on the landlord's phone.** If the tenant signs last, the inventory shows as signed on both phones straight away, but it's locked and the PDF saved the next time the landlord opens the app.
- **Opening documents on iPhone.** Documents open in a new tab; if your iPhone home-screen app shows a blank page, use **Save / share** instead.
- Check-out, comparison, mid-term inspections, fixed-issue status and the agent/clerk role are phase 3.
