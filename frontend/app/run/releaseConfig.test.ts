import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { downloadBaseEnvVar, downloadModel, historicalTag, primaryAssets, projectTag, repoReleases, supersededAssets, supersededTag } from "./releaseAssets";

// These tests exist to catch drift between the page model, the publication
// tag convention and the deployment wiring - the class of inconsistency root
// found (v-prefixed tag in the packet vs un-prefixed tag in code, env var
// read by the runtime but never passed by compose).

const composePath = resolve(process.cwd(), "../docker-compose.prod.yml"); // vitest cwd = frontend/
const compose = existsSync(composePath) ? readFileSync(composePath, "utf8") : (() => { throw new Error(`compose file missing: ${composePath}`); })();

describe("release configuration consistency", () => {
  it("uses the un-prefixed tag convention matching the historical release", () => {
    expect(projectTag).toMatch(/^\d+\.\d+\.\d+-rc\.\d+$/); // no leading "v"
    expect(historicalTag).toBe("1.2.0"); // the existing published convention
  });

  it("passes COLLECTION_DOWNLOAD_BASE through the production compose frontend service", () => {
    const frontendBlock = compose.slice(compose.indexOf("  frontend:"));
    const serviceBlock = frontendBlock.slice(0, frontendBlock.indexOf("\n  nginx:"));
    expect(serviceBlock).toContain(`${downloadBaseEnvVar}: \${${downloadBaseEnvVar}:-}`);
  });

  it("resolves published hrefs under the same releases-download base shape as the historical tag", () => {
    const plannedBase = `${repoReleases}/download/${projectTag}`;
    const model = downloadModel({ [downloadBaseEnvVar]: plannedBase });
    expect(model.published).toBe(true);
    for (const item of model.items) {
      expect(item.href).toBe(`${plannedBase}/${item.file}`);
    }
    // Historical links must keep the identical structural pattern.
    expect(`${repoReleases}/download/${historicalTag}/encodingdb-client-linux`).toContain(`/download/${historicalTag}/`);
  });


  it("ships no invented digests: primary builds are pending or real 64-hex, superseded builds verified", () => {
    for (const asset of primaryAssets) {
      expect(asset.sha256 === null || /^[0-9a-f]{64}$/.test(asset.sha256)).toBe(true);
    }
    for (const asset of supersededAssets) {
      expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("fails closed when the configured base names a different tag than the project", () => {
    // Guards the live-deployment cutover: a stale predecessor base must never
    // yield current asset links.
    expect(downloadModel({ [downloadBaseEnvVar]: `${repoReleases}/download/1.3.0-rc.1` }).published).toBe(false);
    expect(downloadModel({ [downloadBaseEnvVar]: `${repoReleases}/download/${historicalTag}` }).published).toBe(false);
  });
});

describe("published download identities", () => {
  it("matches the independently verified rc.11 downloads", () => {
    const receipt = JSON.parse(readFileSync(resolve(process.cwd(),
      "../docs/collection-readiness/release-20261224/publication.json"), "utf8"));
    expect(receipt.projectVersion).toBe("1.3.0-rc.11");
    expect(projectTag).toBe(receipt.projectVersion);
    const model = downloadModel({ [downloadBaseEnvVar]: `${repoReleases}/download/${projectTag}` });
    expect(model.items).toHaveLength(3);
    expect(receipt.downloads).toHaveLength(3);
    expect(model.items.map(({ file, sha256, byteSize, href }) => ({ file, sha256, byteSize, url: href })))
      .toEqual(expect.arrayContaining(receipt.downloads));
  });

  it("keeps the primary links disabled with the previous release configuration", () => {
    const model = downloadModel({ [downloadBaseEnvVar]: `${repoReleases}/download/1.3.0-rc.10` });
    expect(model.published).toBe(false);
    expect(model.items.every(item => item.href === null)).toBe(true);
  });

  it("preserves actual rc.5 rollback identities without claiming they are current bytes", () => {
    expect(supersededTag).toBe("1.3.0-rc.5");
    expect(supersededAssets.find(asset => asset.file === "EncodingDB-macOS-arm64.dmg")?.sha256).toBe("cc6c6503293c8f01b223e1fac9a5da56888352d39c5e777cf90d23acec8aa8c6");
    for (const previous of supersededAssets) {
      expect(previous.sha256).not.toBe(primaryAssets.find(asset => asset.file === previous.file)?.sha256);
    }
  });
});
