type UpdateResult = { ok: true } | { ok: false; reason?: string; error?: string };

export function createDesktopUpdateActions(options: {
  enabled: () => boolean;
  downloaded: () => boolean;
  canInstall?: () => boolean;
  download: () => Promise<string[]>;
  install: (silent: boolean, forceRunAfter: boolean) => void;
  schedule: (callback: () => void) => void;
  onError: (error: unknown) => void;
}) {
  let transfer: Promise<UpdateResult> | null = null;
  let installing = false;
  let installGeneration = 0;
  return {
    get downloading() { return transfer !== null; },
    get installing() { return installing; },
    resetInstall() { installing = false; installGeneration++; },
    download(): Promise<UpdateResult> {
      if (!options.enabled()) return Promise.resolve({ ok: false, reason: 'UPDATER_DISABLED' });
      if (options.downloaded()) return Promise.resolve({ ok: true });
      if (transfer) return transfer;
      transfer = (async (): Promise<UpdateResult> => {
        try {
          const files = await options.download();
          // electron-updater verifies the checksum before emitting update-downloaded.
          // An empty/fulfilled promise must never manufacture that confirmation.
          if (!files.length || !options.downloaded()) return { ok: false, reason: 'UPDATE_NOT_DOWNLOADED' };
          return { ok: true };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      })().finally(() => { transfer = null; });
      return transfer;
    },
    install(): UpdateResult {
      if (!options.enabled()) return { ok: false, reason: 'UPDATER_DISABLED' };
      if (!options.downloaded()) return { ok: false, reason: 'UPDATE_NOT_DOWNLOADED' };
      if (installing) return { ok: true };
      if (options.canInstall && !options.canInstall()) return { ok: false, reason: 'PRINT_JOBS_ACTIVE' };
      installing = true;
      const generation = ++installGeneration;
      // Let IPC deliver its acknowledgement before Electron closes the renderer.
      options.schedule(() => {
        if (generation !== installGeneration) return;
        try {
          if (options.canInstall && !options.canInstall()) throw new Error('PRINT_JOBS_ACTIVE');
          options.install(true, true);
        }
        catch (error) { installing = false; options.onError(error); }
      });
      return { ok: true };
    },
  };
}

export type UpdateDiagnosticType = "update_available" | "update_downloaded" | "update_install" | "update_error";

/** Finite public code for an updater failure: never the raw message (paths, URLs). */
export function classifyUpdaterError(message: unknown): string {
  const value = String(message ?? "");
  if (/PRINT_JOBS_ACTIVE/.test(value)) return "PRINT_JOBS_ACTIVE";
  if (/net::|ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED/i.test(value)) return "NETWORK_ERROR";
  if (/status 404|\b404\b/.test(value)) return "FEED_NOT_FOUND";
  if (/sha512|checksum|signature/i.test(value)) return "CHECKSUM_MISMATCH";
  if (/EPERM|EACCES|EBUSY|access is denied|permission/i.test(value)) return "PERMISSION_DENIED";
  if (/ENOSPC|disk/i.test(value)) return "DISK_FULL";
  return "UPDATER_ERROR";
}

/** Records each updater step once per offered version, so a 3-minute check loop
 * cannot flood the diagnostics budget. Install attempts always count; the same
 * error for the same version is kept at most every 30 minutes (offline PCs). */
export function createUpdateDiagnostics(record: (type: UpdateDiagnosticType, targetVersion: string | null, errorCode?: string) => void, now: () => number = Date.now) {
  const seen = new Set<string>();
  const lastError = new Map<string, number>();
  const safe = (type: UpdateDiagnosticType, version: unknown, errorCode?: string) => {
    try { record(type, version ? String(version) : null, errorCode); } catch { /* Never affect updates. */ }
  };
  return {
    available(version: unknown) { if (!seen.has(`a:${version}`)) { seen.add(`a:${version}`); safe("update_available", version); } },
    downloaded(version: unknown) { if (!seen.has(`d:${version}`)) { seen.add(`d:${version}`); safe("update_downloaded", version); } },
    install(version: unknown) { safe("update_install", version); },
    error(version: unknown, message: unknown) {
      const code = classifyUpdaterError(message);
      const key = `${version}:${code}`;
      const at = now();
      if (at - (lastError.get(key) ?? -Infinity) < 30 * 60 * 1000) return;
      lastError.set(key, at);
      safe("update_error", version, code);
    },
  };
}
