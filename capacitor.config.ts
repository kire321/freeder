import type { CapacitorConfig } from '@capacitor/cli';

// Freeder native container (Capacitor migration, 2026-12-10).
// webDir points at the Vite PWA build output — the SAME bundle the browser
// serves, so one source tree feeds both the PWA and the APK. The native
// shell only adds app-private storage (see src/model/persistence.ts and
// native-files.ts) and swaps service-worker plumbing for file storage.
const config: CapacitorConfig = {
  appId: 'io.github.kire321.freeder',
  appName: 'freeder',
  webDir: 'dist',
  android: {
    // Owner's daily driver is Android 10 (API 29).
    minSdkVersion: 29,
  },
};

export default config;
