import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { fetchWorkbenchPage } from "./lib/api";
import Home from "./page";

vi.mock("./lib/api", () => ({
  fetchWorkbenchPage: vi.fn(async () => ({
    totalCount: 7,
    rows: [
      {
        id: "row-1",
        createdAt: "2026-08-12T00:00:00.000Z",
        cpuModel: "Apple M2",
        gpuModel: null,
        ramGB: 8,
        os: "macOS 15.6",
        codec: "hevc",
        codecFamily: "hevc",
        encoderName: "hevc_videotoolbox",
        preset: "medium",
        fps: 80.2,
        vmaf: 92.4,
        vmafP5: 91.7,
        fileSizeBytes: 70 * 1024 * 1024,
        videoBitrateBps: 3_950_000,
        sourceFps: 30,
        realTimeRatio: 2.67,
        samples: 3,
        workloadId: "mixed-1080p",
        recipe: {
          id: "recipe-1",
          fingerprint: "recipe-fingerprint-1",
          encoderVersion: "VideoToolbox 1.0",
          tune: null,
          profile: "main",
          level: "5.0",
          tier: "main",
          pixelFormat: "yuv420p10le",
          bitDepth: 10,
          chromaSubsampling: "4:2:0",
          rateControl: {
            requestedMode: "VBR",
            effectiveMode: "VBR",
            qualityValue: null,
            targetBitrateKbps: 3950,
            maxBitrateKbps: 4300,
            bufferSizeKbits: 7900,
            label: "VBR 3950 kbps (max 4300 kbps, buffer 7900 kbit)",
          },
        },
        environment: {
          id: "env-1",
          fingerprint: "env-fingerprint-1",
          cpuArchitecture: "arm64",
          physicalCoreCount: 8,
          logicalThreadCount: 8,
          physicalMemoryBytes: 8589934592,
          gpuModel: null,
          selectedAccelerator: "videotoolbox",
          driverVersion: null,
          osName: "macOS",
          osVersion: "15.6",
          ffmpegBuildFingerprint: "ffmpeg-build-fingerprint-1",
          ffmpegVersion: "7.1",
          clientVersion: "2.4.0",
        },
        versions: {
          aggregatorVersion: "derived-result-aggregation/v2-cluster-bootstrap",
          benchmarkProtocolId: "proto-1",
          benchmarkProtocolVersion: "EDB-2026.1",
          sourceSuiteVersion: "encodingdb-test-suite-v1",
          qualityModelId: "vmaf-v1-sdr-sd",
          formulaVersion: null,
          scoreContextId: null,
          referenceContextVersion: null,
        },
        status: {
          benchmarkProtocol: "ACTIVE",
          artifactState: "RETAINED",
          centerBasis: "accepted",
          scoring: "UNSCORED_NO_PUBLIC_DERIVED_RESULT",
          evidenceTier: "PROVISIONAL",
          eligibleForDefaultRecommendation: false,
        },
        sampleCounts: {
          accepted: 3,
          suspect: 1,
          rejected: 0,
          invalid: 0,
          repetitions: 4,
          independentSources: 2,
          machines: 1,
          contributors: 2,
        },
        performance: {
          encodeFps: 80.2,
          realTimeRatio: 2.67,
        },
        quality: {
          vmafMean: 92.4,
          vmafP5: 91.7,
          qualityModelId: "vmaf-v1-sdr-sd",
        },
        bitrate: {
          videoBitrateBps: 3_950_000,
          fileSizeBytes: 70 * 1024 * 1024,
          workloadReferenceBitrateBps: null,
        },
        confidence: {
          available: false,
          lower: null,
          upper: null,
          width: null,
          unavailableReason: "PL and PL confidence are withheld until a production-activatable reference context is published.",
        },
        pl: {
          total: null,
          components: null,
        },
      },
    ],
  })),
}));

vi.mock("./components/BenchmarksTable", () => ({
  default: ({ initialData, totalCount }: { initialData: Array<{ encoderName: string; status: { scoring: string } }>; totalCount: number }) => (
    <div>
      <div>table-count:{totalCount}</div>
      {initialData.map((row) => <div key={row.encoderName}>{row.encoderName} · {row.status.scoring === "PUBLIC" ? "PL public" : "PL unavailable"}</div>)}
    </div>
  ),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Home page", () => {
  it("renders corpus counts and withheld scoring copy from the API payload", async () => {
    render(await Home({ searchParams: Promise.resolve({}) }));


    expect(screen.getByRole("heading", { level: 1, name: "Video encoding benchmarks" })).toBeInTheDocument();
    expect(screen.getByText("table-count:7")).toBeInTheDocument();
    expect(screen.getByText(/hevc_videotoolbox/)).toBeInTheDocument();
    expect(screen.getAllByText(/PL unavailable/i).length).toBeGreaterThan(0);
    expect(screen.getByRole("link", { name: "Download & run a benchmark" })).toHaveAttribute("href", "/run");
  });
});

describe("corpus disposition totals", () => {
  it.each([[0, 4], [4, 0], [2, 2]])("labels %i accepted and %i suspect runs on the loaded page", async (accepted, suspect) => {
    const baseline = await fetchWorkbenchPage({ page: 1, cpu: "", gpu: "", search: "", preset: "", sort: "", dir: "desc", encoderType: "" });
    vi.mocked(fetchWorkbenchPage).mockResolvedValueOnce({ totalCount: 100, rows: [{ ...baseline.rows[0], sampleCounts: { ...baseline.rows[0].sampleCounts, accepted, suspect } }] });
    render(await Home({}));
    expect(screen.getByText("Runs on this page")).toBeInTheDocument();
    expect(screen.getByText(`${accepted} accepted`)).toBeInTheDocument();
    expect(screen.getByText(`${suspect} suspect`)).toBeInTheDocument();
  });
});

describe("unavailable corpus", () => {
  it("does not describe a fetch failure as an empty accepted corpus", async () => {
    const cause = new Error("Offline");
    const diagnostic = vi.spyOn(console, "error").mockImplementationOnce(() => {});
    try {
      vi.mocked(fetchWorkbenchPage).mockRejectedValueOnce(cause);
      render(await Home({}));
      expect(screen.getByText("Corpus counts temporarily unavailable")).toBeInTheDocument();
      expect(screen.queryByText(/runs on this page/)).not.toBeInTheDocument();
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith("Unable to load benchmark results", cause);
    } finally {
      diagnostic.mockRestore();
    }
  });
});
