# The Hub for iOS

Native SwiftUI companion app syncing your Hub tasks into Apple Reminders ("The Hub") and Hub meetings into Apple Calendar ("The Hub"). Sign in with the same emailed 6-digit code as the web Hub.

## Build

Requires Xcode 16+ (and [XcodeGen](https://github.com/yonaskolb/XcodeGen) if editing `project.yml`):

```sh
xcodegen            # only after editing project.yml
open TheHub.xcodeproj
```

Select your team under Signing & Capabilities and run on device. The app talks to `/api/app/*` (`hub/src/routes/api/app/[...path]/+server.ts`).
