# App Store listing

What goes in App Store Connect for The Hub. Screenshots are in `screenshots/` (6.9-inch, 1320 × 2868):
- `1-tasks.png` (Tasks tab)
- `2-meetings.png` (Meetings tab)
- `3-club-teams.png` (Club — Teams directory)
- `4-club-handbook.png` (Club — Handbook)
- `5-settings.png` (Settings — Apple Reminders & Calendar sync, Privacy & Support)

## App information

- **Name:** The Hub – Agentic AI UW
- **Subtitle:** Club tasks and meetings
- **Bundle ID:** com.evanliu.thehub
- **SKU:** thehub-ios
- **Primary language:** English (U.S.)
- **Category:** Productivity; secondary Education
- **Privacy policy URL:** https://hub.agenticaiuw.com/privacy
- **Support URL:** https://agenticaiuw.com
- **Marketing URL:** https://agenticaiuw.com
- **Copyright:** 2026 Agentic AI UW
- **Price:** Free
- **Availability:** United States
- **Age rating:** 4+ (answer "None" or "No" to every question)

## Promotional text

Your Agentic AI UW tasks and meetings, kept in Reminders and Calendar.

## Description

The Hub is the member app for Agentic AI UW, a student AI club at the University of Wisconsin–Madison.

Sign in with your club email and see:
• Your tasks, grouped by when they're due, with urgent ones marked
• Your team meetings and the club's events, with the time, place and agenda
• Your club directory: teams with weekly meeting times, the club handbook, and the member roster

Your tasks go in a Reminders list called "The Hub" and your meetings go in a calendar called "The Hub". Check a task off in Reminders and it's marked done in the hub.

You need to be on the Agentic AI UW roster to sign in. Ask an exec to add you.

## Keywords

agentic,ai,uw,madison,wisconsin,club,student,tasks,meetings,reminders,calendar

## App privacy

- **Data collected:** Email Address (Contact Info) and Other User Content (task check-offs).
- Both are linked to the user, used only for App Functionality, and not used for tracking.
- Declared in `TheHub/PrivacyInfo.xcprivacy` alongside `NSPrivacyAccessedAPICategoryUserDefaults` (`CA92.1`).

## App Review

- **Sign-in required:** yes. User name `demo@agenticaiuw.com`, password `123456`.
- **Notes:**

1. Physical-device screen recording:
See the attached screen recording captured on a physical iPhone running the latest iOS, starting from app launch and demonstrating sign-in, Reminders/Calendar permissions and sync, Tasks, Meetings, Club (Teams, Handbook, People), Settings, Privacy Policy, and Sign out.

2. App purpose and target audience:
The Hub is the official free companion app for members of Agentic AI UW, a student AI organization at the University of Wisconsin–Madison (https://agenticaiuw.com). Members collaborate across project teams each semester and often miss club deadlines or weekly meeting changes buried in chat. The Hub gives members a fast native view of assigned tasks, team meetings and club events, team schedules, the club handbook, and the member directory, with two-way sync to Apple Reminders ("The Hub" list) and Apple Calendar ("The Hub" calendar).

3. Setup, access instructions, and review credentials:
Accounts are pre-provisioned by club officers on the Agentic AI UW roster (there is no self-service account registration, no public user-generated content feed, and no paid features or in-app purchases). Members sign in with an emailed 6-digit code; there are no passwords.
To review without needing an emailed code:
- Enter demo@agenticaiuw.com and tap "Email me a code".
- The 6-digit demo code 123456 fills in automatically; tap "Sign in". (Demo mode uses local sample data and never contacts external servers.)
- Allow Reminders and Calendar access when prompted.
- Tasks tab: Tap the circle to mark a task done/open, or tap a row for details. Tasks sync to the "The Hub" list in Apple Reminders; checking one off in Reminders updates The Hub on return.
- Meetings tab: View upcoming team meetings and club events (synced to the "The Hub" calendar with optional 30-minute alerts).
- Club tab: Browse and search Teams, Handbook, and People natively.
- Settings tab: Toggle Reminders/Calendar sync and alerts, tap "Sync now", view Privacy Policy or Support links, or tap "Sign out" (which removes the local "The Hub" Reminders list and Calendar from the device). Members can request roster/account removal from any club officer or via https://agenticaiuw.com (also explained in Settings and our Privacy Policy).

4. External services, tools, and platforms:
- Club backend & database: https://hub.agenticaiuw.com, hosted by Agentic AI UW on Cloudflare Workers and Cloudflare D1.
- Login code email delivery: Google Workspace / Gmail (team@agenticaiuw.com), used solely to email 6-digit login codes to rostered members (not used in demo mode).
- Native Apple frameworks only: SwiftUI, EventKit (Reminders & Calendar), Keychain Services, and BackgroundTasks. No third-party SDKs, ads, analytics, payment processors, or AI APIs in the iOS app.

5. Regional differences:
The app is distributed only in the United States (matching our UW–Madison student membership) and functions identically across all regions with no regional variations. Club dates and times display consistently in America/Chicago (Central Time).

6. Regulated industry / third-party material:
The app does not operate in a regulated industry and does not include protected third-party content. All branding, logos, handbook guides, and backend services belong to Agentic AI UW and are submitted by club founder/president Evan Liu (https://agenticaiuw.com).

## Export compliance

The app only uses HTTPS (`ITSAppUsesNonExemptEncryption` is NO), so no documents are needed.
