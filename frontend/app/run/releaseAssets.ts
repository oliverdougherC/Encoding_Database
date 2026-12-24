// Public 1.3.0-rc.11 packages built from 562eae8b6e486aecd83c2d9e98830a05763e222b.
// See docs/collection-readiness/release-20261224/publication.json for public download verification.
// COLLECTION_DOWNLOAD_BASE must still name the exact current release tag.

export const projectTag = "1.3.0-rc.11";
export const supersededTag = "1.3.0-rc.5";
export const cliTag = "1.3.0-rc.1";
export const historicalTag = "1.2.0";
export const repoReleases = "https://github.com/oliverdougherC/Encoding_Database/releases";

// Single source of truth for the runtime variable name; docker-compose.prod.yml
// and deployment docs must use exactly this key (asserted by releaseConfig.test.ts).
export const downloadBaseEnvVar = "COLLECTION_DOWNLOAD_BASE";

export interface ReleaseAsset {
  file: string;
  label: string;
  // null until the packaged build exists and root stamps the verified digest.
  // Never invent one: the page renders "pending publication" honestly instead.
  sha256: string | null;
  // Exact public download length; omitted for historical assets without a size stamp.
  byteSize?: number;
  support: string;
}

// Recommended primary downloads. Signing/support claims describe the current
// build chain; if the packaging lane changes them, root updates these lines at
// integration alongside the stamped digests.
export const primaryAssets: ReleaseAsset[] = [
  {
    file: "EncodingDB-macOS-arm64.dmg",
    label: "macOS (Apple Silicon)",
    sha256: "58615c5e89fc08d8d2577dc6273b600ffece3b9e2a446ffe4cb2b8f56873faa2",
    byteSize: 129846097,
    support: "Requires Apple Silicon and macOS 27 or later. The app opens in Terminal. It uses an ad-hoc signature and has no Apple notarization. See the first-launch guidance below.",
  },
  {
    file: "encodingdb-client-windows.exe",
    label: "Windows (GUI)",
    sha256: "c4d66052c0a27bbd154b3294aa12c0b979a1b49da2f0e6a0c07c4223da3ef358",
    byteSize: 182751196,
    support: "For Windows 11 x86-64. The GUI was tested on a hosted Windows runner. The executable is unsigned, so SmartScreen may warn on first launch. See the first-launch guidance below for temporary folder errors.",
  },
  {
    file: "encodingdb-client-linux.tar.gz",
    label: "Linux (x86-64)",
    sha256: "d5a79aec43b5160a2bac605f43fc57169b54f21794da12ca67150c3434420b14",
    byteSize: 201134737,
    support: "Tested on Ubuntu 24.04 x86-64. Other distributions are unverified. This unsigned archive includes the guided launcher and a command-line entry point for scripts.",
  },
];

// Preserve the actual published rc.5 asset identities for rollback and verification.
export const supersededAssets: ReleaseAsset[] = [
  {
    file: "encodingdb-client-windows.exe",
    label: "Windows GUI (rc.5)",
    sha256: "2ec0a4bcb7d94af340e61a1837bfc9380b51b2dd60bbd1f48eb023dfa24c0379",
    support: "Earlier published rc.5 Windows GUI; no Authenticode signature.",
  },
  {
    file: "encodingdb-client-windows-console.exe",
    label: "Windows console (rc.5)",
    sha256: "05189da160c876f812cd16ae228b76df50bac8925d5763bb3d49ea9f0e42a60e",
    support: "Earlier published rc.5 Windows console; no Authenticode signature.",
  },
  {
    file: "EncodingDB-macOS-arm64.dmg",
    label: "macOS DMG (rc.5)",
    sha256: "cc6c6503293c8f01b223e1fac9a5da56888352d39c5e777cf90d23acec8aa8c6",
    support: "Earlier published rc.5 macOS disk image; ad-hoc signed and not notarized.",
  },
  {
    file: "encodingdb-client-linux.tar.gz",
    label: "Linux archive (rc.5)",
    sha256: "b1a68a039ce78a6bc9718adbae99409865326ea8a8b3fc29e47aaa090ef0f4d8",
    support: "Earlier published rc.5 Linux archive; unsigned.",
  },
];

export interface DownloadModel {
  published: boolean;
  base: string;
  items: Array<ReleaseAsset & { href: string | null }>;
}

// A missing/mismatched base means "assets staged, not yet published": hrefs
// stay null so the page can stage the plan without claiming an unpublished
// URL is live - and without ever resolving current asset names under another tag.
export function downloadModel(env: Record<string, string | undefined>): DownloadModel {
  const base = (env[downloadBaseEnvVar] ?? "").trim().replace(/\/+$/, "");
  const published = base === `${repoReleases}/download/${projectTag}`;
  return {
    published,
    base,
    items: primaryAssets.map((a) => ({ ...a, href: published ? `${base}/${a.file}` : null })),
  };
}
